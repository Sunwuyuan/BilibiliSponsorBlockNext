package segments

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestHTTPListParameterSpellings(t *testing.T) {
	db, mux, hash := fixture(t)
	ids := []string{strings.Repeat("a", 65), strings.Repeat("b", 65), strings.Repeat("c", 65)}
	_, err := db.Exec(`INSERT INTO "sponsorTimes" ("UUID","hashedVideoID",category,"actionType","startTime","endTime","timeSubmitted") VALUES (?1,?4,'sponsor','skip',0,5,1),(?2,?4,'selfpromo','skip',5,10,2),(?3,?4,'sponsor','mute',10,15,3)`, ids[0], ids[1], ids[2], hash)
	if err != nil {
		t.Fatal(err)
	}
	type row struct{ UUID string }
	for _, route := range []string{"/api/searchSegments?videoID=vid&", "/api/skipSegments?videoID=vid&", "/api/skipSegments/" + hash[:4] + "?"} {
		for _, tc := range []struct {
			query string
			want  []string
		}{
			{"category%5B%5D=selfpromo", ids[1:2]},
			{"actionType[]=mute", ids[2:]},
			{"category[]=sponsor&category[]=selfpromo&actionType[]=skip", ids[:2]},
			{"category[1]=selfpromo&category[0]=sponsor&actionType=skip", ids[:2]},
			{"category=selfpromo&category[]=sponsor&actionType[]=skip&actionType=mute", ids},
			{"category=sponsor&category=selfpromo&actionType=skip", ids[:2]},
			{`categories%5B%5D=%5B%22selfpromo%22%5D`, ids[1:2]},
		} {
			t.Run(route+tc.query, func(t *testing.T) {
				w := request(mux, route+tc.query, "", "")
				if w.Code != 200 {
					t.Fatalf("%d %s", w.Code, w.Body.String())
				}
				var rows []row
				switch {
				case strings.HasPrefix(route, "/api/search"):
					var v struct{ Segments []row }
					err = json.Unmarshal(w.Body.Bytes(), &v)
					rows = v.Segments
				case strings.HasPrefix(route, "/api/skipSegments/"):
					var videos []struct{ Segments []row }
					err = json.Unmarshal(w.Body.Bytes(), &videos)
					for _, v := range videos {
						rows = append(rows, v.Segments...)
					}
				default:
					err = json.Unmarshal(w.Body.Bytes(), &rows)
				}
				if err != nil {
					t.Fatal(err)
				}
				var got []string
				for _, s := range rows {
					got = append(got, s.UUID)
				}
				if !slices.Equal(got, tc.want) {
					t.Fatalf("got %v, want %v", got, tc.want)
				}
			})
		}
		for _, query := range []string{"categories[]=selfpromo", "category[]=selfpromo&categories=%5B%22selfpromo%22%5D", "category[]=", "unrelated[]=sponsor"} {
			if w := request(mux, route+query, "", ""); w.Code != 400 {
				t.Errorf("%s%s: got %d %s", route, query, w.Code, w.Body.String())
			}
		}
	}
	for _, tc := range []struct {
		q    string
		want []string
	}{
		{"UUID[]=" + ids[1], ids[1:2]},
		{"UUID[]=" + ids[0] + "&UUID=" + ids[1] + "&UUID[]=" + ids[2], []string{ids[0], ids[2], ids[1]}},
		{"UUID=" + ids[0] + "&UUID[]=" + ids[1] + "&UUID=" + ids[2], []string{ids[0], ids[2], ids[1]}},
		{"UUID[2]=" + ids[2] + "&UUID[0]=" + ids[0], []string{ids[0], ids[2]}},
		{"UUID[]=" + ids[0] + "&UUID[]=" + ids[0], ids[:1]},
	} {
		w := request(mux, "/api/segmentInfo?"+tc.q, "", "")
		var rows []row
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &rows) != nil {
			t.Fatalf("%s: %d %s", tc.q, w.Code, w.Body.String())
		}
		var got []string
		for _, s := range rows {
			got = append(got, s.UUID)
		}
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s: %v", tc.q, got)
		}
	}
}
