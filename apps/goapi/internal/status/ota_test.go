package status

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (rt roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return rt(r) }

func TestDownloadSnapshot(t *testing.T) {
	directory, file := strings.Repeat("a", 40), strings.Repeat("b", 40)
	for _, tt := range []struct {
		name, config string
		valid        bool
	}{{"valid", `{"schemaVersion":1,"data":{"enabled":true}}`, true}, {"invalid schema", `{"schemaVersion":0,"data":{}}`, false}, {"reserved property", `{"schemaVersion":1,"data":{"constructor":1}}`, false}} {
		t.Run(tt.name, func(t *testing.T) {
			client := &http.Client{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
				var value any
				switch req.URL.String() {
				case github + "/git/trees/master":
					value = object{"truncated": false, "tree": []object{{"mode": "040000", "path": "ota", "type": "tree", "sha": directory}}}
				case github + "/git/trees/" + directory:
					value = object{"truncated": false, "tree": []object{{"mode": "100644", "path": "rules.json", "type": "blob", "sha": file, "size": len(tt.config)}}}
				case github + "/git/blobs/" + file:
					value = object{"encoding": "base64", "content": base64.StdEncoding.EncodeToString([]byte(tt.config))}
				default:
					return nil, invalidOTA
				}
				b, err := json.Marshal(value)
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(b)))}, err
			})}
			body, err := downloadOTA(client)
			if (err == nil) != tt.valid {
				t.Fatalf("body=%s err=%v", body, err)
			}
			if tt.valid && !strings.Contains(string(body), `"rules"`) {
				t.Fatal(string(body))
			}
		})
	}
}
