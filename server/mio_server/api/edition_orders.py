"""Template-specific reading order, independent of the episode's storyboard."""

from pydantic import Field

from ..album.edition_orders import order_ids
from ..album.templates import AlbumTemplate
from ..models import Series, StrictModel
from ..storage import Conflict, NotFound
from .album import _find
from .deps import Ctx
from .operations import Router as APIRouter

router = APIRouter(tags=["album"])
_PATH = "/series/{series_id}/edition-orders/{template_id}"


class EditionOrder(StrictModel):
    series_revision: int
    episode_revision: int
    episode_id: str
    panel_ids: list[str]
    can_reorder: bool


class EditionOrderUpdate(StrictModel):
    episode_id: str
    expected_series_revision: int = Field(ge=0, strict=True)
    expected_episode_revision: int = Field(ge=0, strict=True)
    panel_ids: list[str]


def _current(
    ctx: Ctx, series_id: str, episode_id: str, template: AlbumTemplate
) -> tuple[Series, EditionOrder]:
    series = ctx.store.get_series(series_id)
    episode = ctx.store.get_episode(episode_id)
    if episode.series_id != series.id:
        raise NotFound("这部作品中没有指定的话。")
    return series, EditionOrder(
        series_revision=series.revision,
        episode_revision=episode.revision,
        episode_id=episode.id,
        panel_ids=order_ids(episode, series, template),
        can_reorder=template.edition is not None and "reorder" in template.edition.actions,
    )


@router.get(_PATH, response_model=EditionOrder)
def get_edition_order(ctx: Ctx, series_id: str, template_id: str, episode_id: str) -> EditionOrder:
    """Read the complete placement order, including panels without artwork."""
    template = _find(ctx, template_id).value
    with ctx.store.tx():
        _, current = _current(ctx, series_id, episode_id, template)
        return current


@router.put(_PATH, response_model=EditionOrder)
def save_edition_order(
    ctx: Ctx, series_id: str, template_id: str, body: EditionOrderUpdate
) -> EditionOrder:
    """Replace one template's placement order without editing the storyboard."""
    template = _find(ctx, template_id).value
    with ctx.store.tx():
        series, current = _current(ctx, series_id, body.episode_id, template)
        if not current.can_reorder:
            raise Conflict("此画册模板不支持调整画面顺序。")
        if (
            body.expected_series_revision != current.series_revision
            or body.expected_episode_revision != current.episode_revision
        ):
            raise Conflict("作品或本话已更新，请重新载入后再调整画面顺序。")
        if len(body.panel_ids) != len(current.panel_ids) or set(body.panel_ids) != set(
            current.panel_ids
        ):
            raise ValueError("画面顺序必须包含本话的全部分镜，每幕恰好一次。")
        if body.panel_ids != current.panel_ids:
            series.edition_orders.setdefault(template.id, {})[body.episode_id] = body.panel_ids
            current.series_revision = ctx.store.save_series(series).revision
            current.panel_ids = body.panel_ids
        return current
