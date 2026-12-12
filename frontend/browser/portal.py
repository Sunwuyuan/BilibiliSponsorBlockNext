from django.http import HttpResponseRedirect
from django.core.paginator import Paginator
from .site_ui import page
from django.urls import reverse

from .analytics import read_statistics
from .stats_api import _cached_database_result, _fetch_top_users


def leaders(limit):
    data = _cached_database_result('top-users', lambda: _fetch_top_users('totalSubmissions', False),
                                   'totalSubmissions', 'false')
    return list(zip(data['userNames'], data['totalSubmissions'], data['minutesSaved'], data['viewCounts']))[:limit]


def home(request):
    if any(request.GET.get(key) for key in ('videoid', 'uuid', 'username', 'userid')):
        return HttpResponseRedirect(reverse('index') + '?' + request.GET.urlencode())
    data = read_statistics() or {}
    return page(request, 'home', summary=data.get('summary', {}), leaders=leaders(5))


def ranking(request):
    result = Paginator(leaders(100), 25).get_page(request.GET.get('page'))
    return page(request, 'ranking', leaders=list(result), number=result.number, pages=result.paginator.num_pages, start=result.start_index())


def overview(request):
    data = read_statistics() or {}
    result = Paginator(data.get('activity', [])[::-1], 30).get_page(request.GET.get('page'))
    return page(request, 'overview', summary=data.get('summary', {}), days=list(result), number=result.number, pages=result.paginator.num_pages)
