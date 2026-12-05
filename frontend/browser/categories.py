# SPDX-License-Identifier: AGPL-3.0-or-later
"""Category names, filters and reporting columns share this local catalogue."""
from dataclasses import dataclass


@dataclass(frozen=True)
class CategoryDefinition:
    label: str
    stats_field: str
    stats_order: int


CATEGORY_DEFINITIONS = {
    'sponsor': CategoryDefinition('赞助/恰饭', 'categorySumSponsor', 0),
    'selfpromo': CategoryDefinition('无偿/自我推广', 'categorySumSelfpromo', 4),
    'exclusive_access': CategoryDefinition('独家访问/抢先体验', 'categorySumExclusiveAccess', 9),
    'interaction': CategoryDefinition('三连/互动提醒', 'categorySumInteraction', 3),
    'poi_highlight': CategoryDefinition('精彩时刻/重点', 'categorySumHighlight', 7),
    'intro': CategoryDefinition('过场/开场动画', 'categorySumIntro', 1),
    'outro': CategoryDefinition('鸣谢/结束画面', 'categorySumOutro', 2),
    'preview': CategoryDefinition('回顾/概要', 'categorySumPreview', 6),
    'padding': CategoryDefinition('填充内容/前黑/后黑', 'categorySumPadding', 10),
    'filler': CategoryDefinition('离题闲聊/玩笑', 'categorySumFiller', 8),
    'music_offtopic': CategoryDefinition('音乐:非音乐部分', 'categorySumMusicOfftopic', 5),
    'jumpscare': CategoryDefinition('惊吓片段', 'categorySumJumpscare', 11),
}

CATEGORY_LABELS = {name: definition.label for name, definition in CATEGORY_DEFINITIONS.items()}
CATEGORY_CHOICES = tuple(CATEGORY_LABELS.items())
# Preserve the legacy array positions when extending reporting statistics.
STATS_CATEGORY_IDS = tuple(sorted(CATEGORY_DEFINITIONS, key=lambda name: CATEGORY_DEFINITIONS[name].stats_order))
CATEGORY_STATS_FIELDS = tuple(CATEGORY_DEFINITIONS[name].stats_field for name in STATS_CATEGORY_IDS)


def category_label(value: str) -> str:
    return CATEGORY_LABELS.get(value, value)
