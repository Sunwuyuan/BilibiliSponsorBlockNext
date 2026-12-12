# SPDX-License-Identifier: AGPL-3.0-or-later
from unittest.mock import patch

from django.test import RequestFactory, SimpleTestCase, override_settings

from .views import FilteredSponsortimeListView, updated, view_404


class ContributorIdentityTests(SimpleTestCase):
    @patch('browser.views.updated', return_value='')
    @patch('browser.views.SingleTableView.get_context_data', return_value={})
    @patch('browser.views.Username.objects.filter')
    def test_name_search_keeps_distinct_public_ids(self, names, _context, _updated):
        ids = ['a' * 64, 'b' * 64]
        names.return_value.order_by.return_value.values_list.return_value = ids
        view = FilteredSponsortimeListView()
        view.setup(RequestFactory().get('/browser/', {'username': 'same'}))
        result = view.get_context_data()['account_search']
        names.assert_called_once_with(username='same')
        self.assertEqual(result['ids'], ids)
        self.assertRedirects(self.client.get('/username/same/'), '/browser/?username=same', fetch_redirect_response=False)


class NotFoundPageTests(SimpleTestCase):
    def test_404_page_renders_without_table_context(self):
        request = RequestFactory().get('/username/missing/')

        with patch('browser.views.updated', return_value='2026-04-06 00:00:00'):
            response = view_404(request, exception=None)

        self.assertEqual(response.status_code, 404)
        self.assertContains(
            response,
            '"kind": "missing"',
            status_code=404,
        )

    @override_settings(
        DEBUG=False,
        CACHES={'default': {'BACKEND': 'django.core.cache.backends.locmem.LocMemCache'}},
    )
    def test_missing_route_uses_404_handler(self):
        with patch('browser.views.updated', return_value='2026-04-06 00:00:00'):
            response = self.client.get('/definitely-missing/')

        self.assertEqual(response.status_code, 404)


class UpdatedTimestampTests(SimpleTestCase):
    @patch('browser.views.Config.objects.filter')
    def test_missing_updated_value_has_fallback(self, filter_mock):
        filter_mock.return_value.values_list.return_value.first.return_value = None

        self.assertEqual(updated(), '更新时间未知')

    @patch('browser.views.Config.objects.filter')
    def test_invalid_updated_value_has_fallback(self, filter_mock):
        filter_mock.return_value.values_list.return_value.first.return_value = 'invalid'

        self.assertEqual(updated(), '更新时间未知')
