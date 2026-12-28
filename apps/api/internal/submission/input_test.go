package submission

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestInputContracts(t *testing.T) {
	cfg := object{"mode": "test", "minUserIDLength": 1}
	for _, c := range []struct {
		name, query, body string
		status            int
	}{
		{"query submission", "videoID=test&userID=u&startTime=.5&endTime=2&category=sponsor", "", 200},
		{"numeric cid", "", `{"videoID":"test","userID":"u","cid":1,"segments":[{"segment":["1",2],"category":"sponsor"}]}`, 200},
		{"duplicate range", "", `{"videoID":"test","userID":"u","segments":[{"segment":[1,2],"category":"sponsor"},{"segment":["1",2],"category":"sponsor"}]}`, 400},
		{"unknown body field", "", `{"verifiedUserID":"forged"}`, 400},
		{"description", "", `{"segments":[{"segment":[1,2],"category":"sponsor","description":{}}]}`, 400},
		{"nonfinite", "", `{"segments":[{"segment":["Infinity",2],"category":"sponsor"}]}`, 400},
		{"conflicting identity", "userID=v", `{"userID":"u"}`, 400},
		{"conflicting cid", "cid=1", `{"cid":"2"}`, 400},
		{"repeated query", "userID=a&userID=b", "", 400},
		{"oversized JSON", "", strings.Repeat(" ", 100*1024+1), 413},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", "/api/skipSegments?"+c.query, strings.NewReader(c.body))
			r.Header.Set("Content-Type", "application/json")
			_, err := parse(httptest.NewRecorder(), r, cfg)
			status := 200
			var p problem
			if err != nil {
				if !errors.As(err, &p) {
					t.Fatal(err)
				}
				status = p.code
			}
			if status != c.status {
				t.Fatalf("status %d want %d error %v", status, c.status, err)
			}
		})
	}
}
