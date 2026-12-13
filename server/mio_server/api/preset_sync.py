"""Operations for previewing and applying workshop preset changes to existing albums."""

from pydantic import BaseModel

from .. import preset_sync as S
from .deps import Ctx
from .operations import Router as APIRouter

router = APIRouter(tags=["preset sync"])


class PreviewRequest(BaseModel):
    source_series_id: str
    preset_id: str
    album_id: str
    episode_id: str


@router.post("/preset-sync/preview", response_model=S.PresetSyncPreview)
def preview_preset_sync(ctx: Ctx, body: PreviewRequest):
    """Compare a live preset with the frozen snapshot and each panel's effective values."""
    return S.preview_sync(
        ctx, body.source_series_id, body.preset_id, body.album_id, body.episode_id
    )


@router.post("/preset-sync/apply", response_model=S.PresetSyncResult)
def apply_preset_sync(ctx: Ctx, body: S.PresetSyncApply):
    """Apply reviewed changes in one episode revision, rejecting stale previews and busy work."""
    return S.apply_sync(ctx, body)
