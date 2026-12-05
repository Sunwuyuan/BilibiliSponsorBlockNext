from django.http import HttpResponseRedirect
from django.shortcuts import render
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
    return render(request, 'portal/home.html', {'summary': data.get('summary', {}), 'leaders': leaders(5)})


def ranking(request):
    return render(request, 'portal/ranking.html', {'leaders': leaders(100)})


def overview(request):
    data = read_statistics() or {}
    return render(request, 'portal/overview.html', {'summary': data.get('summary', {}),
                  'days': list(reversed(data.get('activity', [])[-30:]))})
