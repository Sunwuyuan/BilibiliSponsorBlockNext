package httpserver

import (
	"net/http"
	"strings"
)

// Express matches literal route names case-insensitively. Keep all user-supplied
// path components (hashes, feature names, IDs and usernames) case-sensitive.
var apiNames = func() map[string]string {
	const names = `skipSegments chapterNames cidReplacement searchSegments voteOnSponsorTime viewedVideoSponsorTime setUsername getUsername userID getViewsForUser getSavedTimeForUser contributionStats communityStats userInfo userStats status ready ota capabilities mirror lockCategories lockReason shadowBanUser warnUser addUserAsVIP addUserAsTempVIP isUserVIP segmentShift segmentInfo clearCache purgeAllSegments feature featureFlag videoLabels portVideo votePort updatePortedSegments site federation getDaysSavedFormatted getTotalStats getTopUsers getTopCategoryUsers`
	result := make(map[string]string)
	for _, name := range strings.Fields(names) {
		result[strings.ToLower(name)] = name
	}
	return result
}()

// NormalizeRoute removes an optional trailing slash before the permission and
// rate-limit checks. RequestURI retains the original target for signatures.
func NormalizeRoute(next http.Handler, mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(r.URL.Path) > 5 && r.URL.RawPath == "" && strings.EqualFold(r.URL.Path[:5], "/api/") {
			name, rest, found := strings.Cut(r.URL.Path[5:], "/")
			if canonical, ok := apiNames[strings.ToLower(name)]; ok && (canonical != name || r.URL.Path[:5] != "/api/") {
				r = r.Clone(r.Context())
				r.URL.Path = "/api/" + canonical
				if found {
					r.URL.Path += "/" + rest
				}
			}
		}
		if r.URL.RawPath == "" && strings.HasSuffix(r.URL.Path, "/") && r.URL.Path != "/" && !strings.HasPrefix(r.URL.Path, "/api/site/") {
			alternate := r.Clone(r.Context())
			alternate.URL.Path = strings.TrimSuffix(alternate.URL.Path, "/")
			probe := alternate.Clone(r.Context())
			if probe.Method == http.MethodOptions {
				probe.Method = http.MethodGet
			}
			if _, pattern := mux.Handler(probe); pattern != "" {
				r = alternate
			}
		}
		next.ServeHTTP(w, r)
	})
}

// Router provides the OPTIONS response expected by browser clients.
func Router(mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodOptions {
			var allowed []string
			probe := r.Clone(r.Context())
			for _, method := range []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"} {
				probe.Method = method
				if _, pattern := mux.Handler(probe); pattern != "" {
					allowed = append(allowed, method)
				}
			}
			if len(allowed) > 0 {
				value := strings.Join(allowed, ",")
				w.Header().Set("Allow", value)
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				_, _ = w.Write([]byte(value))
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}
