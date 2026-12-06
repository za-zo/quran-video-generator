"""Minimal Buffer GraphQL API client (https://api.buffer.com).

Used by the auto-post worker (worker/poster.py) to publish generated videos
to the social channels connected in the Buffer account (TikTok, Instagram,
Facebook, …).

API summary (see https://developers.buffer.com):
  * GraphQL endpoint  : POST https://api.buffer.com
  * Auth              : ``Authorization: Bearer <personal API key>``
                        (created at publish.buffer.com → Settings → API)
  * Custom scalars    : ids use dedicated scalar types — variables must be
                        declared with them, NOT ``ID!``: ``OrganizationId``,
                        ``AssetId``, ``ChannelId``… (a plain ``ID!``
                        variable fails validation with "used in position
                        expecting type …").
  * Uploads           : POST https://uploads.buffer.com/uploads/url
                        (Buffer downloads the file from a public URL and
                        returns an asset object; videos must be attached to
                        posts by asset ``id``, not by URL)
  * createPost        : assets take ``{video: {id: …}}``, scheduling via
                        ``schedulingType`` (automatic|notification) +
                        ``mode`` (shareNow|addToQueue|customScheduled),
                        ``dueAt`` (ISO 8601 UTC) and ``saveToDraft``.
                        Instagram REQUIRES ``metadata.instagram.type``
                        (post|story|reel) — vertical videos post as reels.
                        Facebook takes an optional ``metadata.facebook.type``
                        (post|reel|story); TikTok needs no metadata.

The client is intentionally dependency-light (``requests`` only) and raises
``BufferAPIError`` with an operator-readable message on every failure path:
the worker just logs the message into the execution popup.
"""

from __future__ import annotations

import time
from typing import Any, Callable

import requests

API_URL = "https://api.buffer.com"
UPLOADS_URL = "https://uploads.buffer.com"

# Asset status values returned by the assets query.
ASSET_READY = "ready"
ASSET_FAILED = "failed"


class BufferAPIError(Exception):
    """A Buffer API call failed (network, auth, GraphQL error, MutationError)."""


def _extract_asset_id(payload: Any) -> str | None:
    """Best-effort extraction of the asset id from an upload response.

    The documented response is the asset object itself (``{"id": …}``), but
    be defensive about wrappers (``data``, ``asset``) in case the shape
    changes.
    """
    if not isinstance(payload, dict):
        return None
    for key in ("id", "assetId"):
        if isinstance(payload.get(key), str) and payload[key]:
            return payload[key]
    for wrapper in ("asset", "data"):
        inner = payload.get(wrapper)
        if isinstance(inner, dict):
            found = _extract_asset_id(inner)
            if found:
                return found
    return None


def _extract_asset_status(payload: Any) -> str | None:
    if isinstance(payload, dict):
        status = payload.get("status")
        if isinstance(status, str):
            return status
        for wrapper in ("asset", "data"):
            inner = payload.get(wrapper)
            if isinstance(inner, dict) and isinstance(inner.get("status"), str):
                return inner["status"]
    return None


class BufferClient:
    """Tiny GraphQL + uploads client, safe to instantiate per request."""

    def __init__(self, api_key: str, *, timeout: float = 30.0) -> None:
        if not api_key:
            raise BufferAPIError("no Buffer API key configured")
        self.api_key = api_key
        self.timeout = timeout

    # --- Low-level helpers -------------------------------------------------------

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }

    def graphql(self, query: str, variables: dict[str, Any] | None = None) -> dict[str, Any]:
        """POST one GraphQL request; raise on transport / GraphQL errors."""
        try:
            resp = requests.post(
                API_URL,
                headers=self._headers(),
                json={"query": query, "variables": variables or {}},
                timeout=self.timeout,
            )
        except requests.RequestException as exc:
            raise BufferAPIError(f"Buffer API unreachable: {exc}") from exc

        if resp.status_code == 401:
            raise BufferAPIError(
                "Buffer API rejected the key (401 Unauthorized) — check the API key "
                "in the Auto Post settings"
            )
        if resp.status_code == 429:
            retry = resp.headers.get("Retry-After")
            raise BufferAPIError(
                "Buffer API rate limit hit (429)"
                + (f" — retry after {retry}s" if retry else "")
            )
        if resp.status_code >= 400:
            raise BufferAPIError(
                f"Buffer API error HTTP {resp.status_code}: {resp.text[:300]}"
            )

        try:
            body = resp.json()
        except ValueError as exc:
            raise BufferAPIError(f"Buffer API returned invalid JSON: {resp.text[:300]}") from exc

        errors = body.get("errors")
        if errors:
            messages = "; ".join(
                str(e.get("message") if isinstance(e, dict) else e) for e in errors[:3]
            )
            raise BufferAPIError(f"Buffer API error: {messages}")
        data = body.get("data")
        if not isinstance(data, dict):
            raise BufferAPIError(f"Unexpected Buffer API response: {str(body)[:300]}")
        return data

    # --- Queries -----------------------------------------------------------------

    ORGS_QUERY = """
        query GetOrganizations {
          account { organizations { id name } }
        }
    """

    CHANNELS_QUERY = """
        query GetChannels($organizationId: OrganizationId!) {
          channels(input: { organizationId: $organizationId }) {
            id
            name
            service
            type
          }
        }
    """

    ASSETS_QUERY = """
        query GetAssets($organizationId: OrganizationId!, $ids: [AssetId!]!) {
          assets(input: { organizationId: $organizationId, ids: $ids }) {
            edges { node { id status type } }
          }
        }
    """

    def get_organizations(self) -> list[dict[str, Any]]:
        data = self.graphql(self.ORGS_QUERY)
        account = data.get("account") or {}
        orgs = account.get("organizations") or []
        return [o for o in orgs if isinstance(o, dict) and o.get("id")]

    def get_channels(self, organization_id: str) -> list[dict[str, Any]]:
        data = self.graphql(self.CHANNELS_QUERY, {"organizationId": organization_id})
        channels = data.get("channels") or []
        return [c for c in channels if isinstance(c, dict) and c.get("id")]

    def get_assets(self, organization_id: str, ids: list[str]) -> list[dict[str, Any]]:
        if not ids:
            return []
        data = self.graphql(
            self.ASSETS_QUERY, {"organizationId": organization_id, "ids": ids}
        )
        edges = ((data.get("assets") or {}).get("edges")) or []
        return [e["node"] for e in edges if isinstance(e, dict) and isinstance(e.get("node"), dict)]

    # --- Upload from URL ----------------------------------------------------------

    def upload_video_from_url(
        self,
        *,
        url: str,
        name: str,
        organization_id: str,
    ) -> dict[str, Any]:
        """Ask Buffer to fetch a video from a public URL.

        Returns the asset payload (at least ``{"id": …, "status": …}``). When
        the asset is still ``processing``, callers should poll
        :meth:`wait_asset_ready` until Buffer marks it ``ready``.
        """
        try:
            resp = requests.post(
                f"{UPLOADS_URL}/uploads/url",
                headers={**self._headers(), "Prefer": "wait=30"},
                json={
                    "url": url,
                    "metadata": {"name": name, "organizationId": organization_id},
                },
                timeout=max(self.timeout, 60.0),
            )
        except requests.RequestException as exc:
            raise BufferAPIError(f"Buffer upload request failed: {exc}") from exc

        if resp.status_code == 401:
            raise BufferAPIError("Buffer upload rejected the key (401 Unauthorized)")
        if resp.status_code == 429:
            raise BufferAPIError("Buffer upload rate limit hit (429) — try again later")
        if resp.status_code >= 400:
            raise BufferAPIError(
                f"Buffer upload failed HTTP {resp.status_code}: {resp.text[:300]}"
            )

        try:
            payload = resp.json()
        except ValueError as exc:
            raise BufferAPIError(
                f"Buffer upload returned invalid JSON: {resp.text[:300]}"
            ) from exc

        asset_id = _extract_asset_id(payload)
        if not asset_id:
            raise BufferAPIError(
                f"Buffer upload response missing an asset id: {str(payload)[:300]}"
            )
        status = _extract_asset_status(payload) or "processing"
        return {"id": asset_id, "status": status}

    def wait_asset_ready(
        self,
        *,
        organization_id: str,
        asset_id: str,
        timeout_s: float = 300.0,
        should_stop: Callable[[], bool] | None = None,
        on_poll: Callable[[float], None] | None = None,
    ) -> dict[str, Any]:
        """Poll the assets query until the upload is ``ready`` or ``failed``.

        Backoff follows the official guidance: wait 5s before the first
        poll, double after each poll, capped at 60s. Transient polling
        errors are retried until the deadline.
        """
        deadline = time.monotonic() + timeout_s
        delay = 5.0
        while True:
            if should_stop is not None and should_stop():
                raise BufferAPIError("canceled while waiting for the video upload")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise BufferAPIError(
                    f"Buffer did not finish processing the video within {int(timeout_s)}s"
                )
            time.sleep(min(delay, remaining))
            try:
                assets = self.get_assets(organization_id, [asset_id])
            except BufferAPIError:
                # Transient polling failure — keep trying until the deadline.
                if time.monotonic() >= deadline:
                    raise
                delay = min(60.0, delay * 2)
                continue
            asset = assets[0] if assets else None
            if asset and asset.get("status") == ASSET_READY:
                return asset
            if asset and asset.get("status") == ASSET_FAILED:
                raise BufferAPIError("Buffer could not process the video (asset failed)")
            if on_poll is not None:
                on_poll(delay)
            delay = min(60.0, delay * 2)

    # --- createPost ----------------------------------------------------------------

    CREATE_POST_MUTATION = """
        mutation CreatePost($input: CreatePostInput!) {
          createPost(input: $input) {
            ... on PostActionSuccess { post { id dueAt } }
            ... on MutationError { message }
          }
        }
    """

    # Post types Buffer requires per platform for vertical (9:16) videos.
    # Instagram REJECTS a post without ``metadata.instagram.type`` —
    # "Instagram posts require a type (post, story, or reel)" — and reels
    # are the native format for 1080x1920 videos.
    _REEL_POST_TYPES = {
        "instagram": {"type": "reel", "shouldShareToFeed": True},
        "facebook": {"type": "reel"},
    }

    def create_post(
        self,
        *,
        channel_id: str,
        text: str,
        video_asset_id: str,
        service: str = "",
        mode: str = "now",
        due_at: str | None = None,
    ) -> dict[str, Any]:
        """Create a video post; return the Buffer post (``id`` / ``dueAt``).

        ``service`` is the channel's platform (``tiktok`` / ``instagram`` /
        ``facebook``) — it drives the required platform metadata:
          * instagram → ``metadata.instagram`` ``{type: "reel",
            shouldShareToFeed: true}`` (mandatory, validated against the
            live API)
          * facebook  → ``metadata.facebook`` ``{type: "reel"}``
          * tiktok   → no metadata needed

        ``mode`` mapping (config value → Buffer input):
          * ``now``   → mode ``shareNow`` (publish IMMEDIATELY on the page);
                        falls back to ``customScheduled`` with ``dueAt``=now
                        if the schema ever rejects ``shareNow``
          * ``queue``  → mode ``addToQueue``
          * ``draft``  → mode ``addToQueue`` + ``saveToDraft: true``
        """
        post_input: dict[str, Any] = {
            "channelId": channel_id,
            "text": text,
            "schedulingType": "automatic",
            "assets": [{"video": {"id": video_asset_id}}],
        }
        platform_meta = self._REEL_POST_TYPES.get((service or "").lower())
        if platform_meta is not None:
            post_input["metadata"] = {service.lower(): platform_meta}
        if mode == "now":
            post_input["mode"] = "shareNow"
        elif mode == "draft":
            post_input["mode"] = "addToQueue"
            post_input["saveToDraft"] = True
        else:  # queue
            post_input["mode"] = "addToQueue"

        try:
            data = self.graphql(self.CREATE_POST_MUTATION, {"input": post_input})
        except BufferAPIError as exc:
            # "shareNow" isn't in the official mode examples — retry once
            # with the fully documented customScheduled + dueAt=now shape.
            if mode == "now" and "mode" in str(exc):
                fallback = dict(post_input)
                fallback["mode"] = "customScheduled"
                fallback["dueAt"] = due_at or _now_iso()
                data = self.graphql(self.CREATE_POST_MUTATION, {"input": fallback})
            else:
                raise

        result = data.get("createPost") or {}
        if isinstance(result.get("post"), dict) and result["post"].get("id"):
            return result["post"]
        message = result.get("message") or "createPost returned no post"
        raise BufferAPIError(f"Buffer rejected the post: {message}")


def _now_iso() -> str:
    from datetime import datetime, timezone as _tz

    return datetime.now(_tz.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
