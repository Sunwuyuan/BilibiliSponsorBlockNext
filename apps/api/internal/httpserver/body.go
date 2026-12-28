package httpserver

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strings"
)

// JSONBody enforces the Express JSON parser's 100 KiB limit on the decoded
// body. Keep the exact bytes available for signed mirror reports.
func JSONBody(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mediaType, params, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if mediaType != "application/json" || r.Body == nil || r.ContentLength == 0 {
			next.ServeHTTP(w, r)
			return
		}
		if charset := strings.ToLower(params["charset"]); charset != "" && charset != "utf-8" && charset != "utf8" {
			http.Error(w, "Unsupported charset", http.StatusUnsupportedMediaType)
			return
		}
		var body io.Reader = r.Body
		var decoded io.ReadCloser
		var err error
		switch strings.ToLower(r.Header.Get("Content-Encoding")) {
		case "", "identity":
		case "gzip":
			decoded, err = gzip.NewReader(body)
		case "deflate":
			decoded, err = zlib.NewReader(body)
		default:
			http.Error(w, "Unsupported content encoding", http.StatusUnsupportedMediaType)
			return
		}
		if err != nil {
			http.Error(w, "Invalid compressed body", http.StatusBadRequest)
			return
		}
		if decoded != nil {
			defer decoded.Close()
			body = decoded
		}
		const limit = 100 << 10
		raw, err := io.ReadAll(io.LimitReader(body, limit+1))
		if err != nil {
			http.Error(w, "Invalid request body", http.StatusBadRequest)
			return
		}
		if len(raw) > limit {
			http.Error(w, "Request entity too large", http.StatusRequestEntityTooLarge)
			return
		}
		if len(raw) != 0 {
			trimmed := bytes.TrimSpace(raw)
			if len(trimmed) == 0 || (trimmed[0] != '[' && trimmed[0] != '{') || !json.Valid(trimmed) {
				http.Error(w, "Invalid JSON", http.StatusBadRequest)
				return
			}
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		next.ServeHTTP(w, r)
	})
}
