from django.http import JsonResponse
from django.shortcuts import render
from django.utils.cache import patch_vary_headers

from .categories import CATEGORY_LABELS, category_label
from .models import Username, Vipuser
from .tables import SponsortimeTable


def page(request, kind, status=200, **data):
    payload = {'kind': kind, **data}
    if request.headers.get('X-Site-View') == '1':
        response = JsonResponse(payload, status=status)
    else:
        response = render(request, 'site.html', {'payload': payload}, status=status)
    patch_vary_headers(response, ['X-Site-View'])
    return response


def simple(request, **params):
    return page(request, request.resolver_match.url_name, **params)


def segment(record, names, vips):
    return dict(uuid=record.uuid, videoid=record.videoid, userid=record.user_id,
                username=names.get(record.user_id), vip=record.user_id in vips,
                starttime=SponsortimeTable.render_time(record.starttime),
                endtime=SponsortimeTable.render_time(record.endtime),
                length=SponsortimeTable.render_time(record.length()),
                timesubmitted=SponsortimeTable.render_timesubmitted(record.timesubmitted),
                category=category_label(record.category), description=record.description,
                actiontype=record.actiontype, votes=record.votes, views=record.views,
                locked=record.locked, hidden=record.hidden, shadowhidden=record.shadowhidden,
                useragent=record.useragent, duration=SponsortimeTable.render_time(record.videoduration))


class BrowserPage:
    def render_to_response(self, context, **kwargs):
        table = context['table']
        records = [row.record for row in table.paginated_rows]
        target = context.get('uuid')
        users = {record.user_id for record in records}
        if target:
            users.add(target.user_id)
        names = dict(Username.objects.filter(userid__in=users).values_list('userid', 'username'))
        vips = set(Vipuser.objects.filter(userid__in=users).values_list('userid', flat=True))
        fields = ('videoid', 'userid', 'username', 'updated', 'submissions', 'ignored', 'hidden', 'youtube_bindings', 'binding_page', 'binding_pages',
                  'account_search', 'user_submissions', 'user_ignored', 'percent_ignored', 'user_hidden', 'views',
                  'ignored_views', 'percent_ignored_views', 'vip', 'has_vip_users', 'unique_userids', 'start')
        details = {key: context[key] for key in fields if key in context}
        locks = [(action, category_label(lock.category), lock.reason) for action in ('skip', 'full', 'mute')
                 for lock in context.get('lockcategories_' + action) or []]
        return page(self.request, self.request.resolver_match.url_name, **details, locks=locks,
                    warnings=list(context.get('warnings', [])), categories=CATEGORY_LABELS,
                    target=segment(target, names, vips) if target else None,
                    records=[segment(record, names, vips) for record in records],
                    columns=[column.name for column in table.columns],
                    filters=list(context['filter'].form.fields) if 'filter' in context else [],
                    number=table.page.number, pages=table.paginator.num_pages)
