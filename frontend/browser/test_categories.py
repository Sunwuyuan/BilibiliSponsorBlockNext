# SPDX-License-Identifier: AGPL-3.0-or-later
from unittest.mock import patch
from django.test import SimpleTestCase
from .categories import CATEGORY_CHOICES, STATS_CATEGORY_IDS, category_label
from .filters import UserIDFilter


class CategoryTests(SimpleTestCase):
    def test_jumpscare_is_available_in_filters_and_rendering(self):
        self.assertIn(('jumpscare', '惊吓片段'), CATEGORY_CHOICES)
        self.assertIn(('jumpscare', '惊吓片段'), UserIDFilter.base_filters['category'].extra['choices'])
        self.assertEqual(category_label('jumpscare'), '惊吓片段')
        self.assertEqual(category_label('unknown_category'), 'unknown_category')

    def test_old_reporting_array_positions_are_preserved(self):
        self.assertEqual(STATS_CATEGORY_IDS, (
            'sponsor', 'intro', 'outro', 'interaction', 'selfpromo', 'music_offtopic',
            'preview', 'poi_highlight', 'filler', 'exclusive_access', 'padding', 'jumpscare',
        ))

    @patch('browser.stats_api._cached_database_result', return_value={'userNames': []})
    def test_jumpscare_category_leaderboard_is_accepted(self, result):
        response = self.client.get('/stats/api/top-category-users?sortType=2&category=jumpscare')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(result.call_args.args[-1], 'jumpscare')
