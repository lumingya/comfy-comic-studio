"""Product limits for known image routes, independent of remote capability discovery."""

from __future__ import annotations


def validate_reference_count(kind: str, model: str, count: int) -> None:
    # This is Mio's product limit. An unknown/null provider limit does not confirm it.
    if kind == "chat_image" and model == "gpt-image-2.6-flare" and count > 10:
        raise ValueError(
            f"{model} 最多使用 10 张参考图（含编辑原图），当前为 {count} 张；请减少参考图后重新提交"
        )
