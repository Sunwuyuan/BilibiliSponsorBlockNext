# SPDX-License-Identifier: AGPL-3.0-or-later
from django.urls import path

from . import views
from . import stats_api
from . import portal
from django.views.generic import TemplateView

urlpatterns = [
    path('', portal.home, name='home'),
    path('browser/', views.FilteredSponsortimeListView.as_view(), name='index'),
    path('stats/', portal.ranking, name='ranking'),
    path('stats/overview/', portal.overview, name='overview'),
    path('install/', TemplateView.as_view(template_name='portal/install.html'), name='install'),
    path('donate/', TemplateView.as_view(template_name='portal/support.html'), name='support'),
    path('api/getTotalStats', stats_api.get_total_stats, name='get_total_stats'),
    path('api/getDaysSavedFormatted', stats_api.get_days_saved_formatted, name='get_days_saved_formatted'),
    path('api/getTopUsers', stats_api.get_top_users, name='get_top_users'),
    path('api/getTopCategoryUsers', stats_api.get_top_category_users, name='get_top_category_users'),
    path('stats/api/overview', stats_api.get_stats_overview, name='stats_overview'),
    path('stats/api/total', stats_api.get_total_stats, name='stats_total'),
    path('stats/api/top-users', stats_api.get_top_users, name='stats_top_users'),
    path('stats/api/top-category-users', stats_api.get_top_category_users, name='stats_top_category_users'),
    path('stats/api/days-saved', stats_api.get_days_saved_formatted, name='stats_days_saved'),
    path('video/<videoid>/', views.FilteredVideoListView.as_view(), name='video'),
    path('userid/<userid>/', views.FilteredUserIDListView.as_view(), name='userid'),
    path('username/<path:username>/', views.FilteredUsernameListView.as_view(), name='username'),
    path('uuid/<uuid>/', views.FilteredUUIDListView.as_view(), name='uuid'),
]
