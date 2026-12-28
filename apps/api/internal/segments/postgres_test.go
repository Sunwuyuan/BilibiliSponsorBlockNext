package segments

import (
	"database/sql"
	"net/http"
	"os"
	"strings"
	"testing"

	_ "github.com/lib/pq"
)

func TestPostgresChapterAndNumericResponse(t *testing.T) {
	dsn := os.Getenv("SEGMENTS_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("requires PostgreSQL with pg_trgm")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`CREATE TEMP TABLE "sponsorTimes" ("videoID" text,cid text,"actionType" text,description text,hidden numeric,"shadowHidden" numeric,locked numeric,votes numeric,"UUID" text);
 CREATE TEMP TABLE "videoInfo" ("videoID" text,cid text,"channelID" text);
 INSERT INTO "videoInfo" VALUES ('v','1','channel');
 INSERT INTO "sponsorTimes" VALUES ('v','1','chapter','match',0,0,0,3,repeat('a',65)), ('v','1','chapter','hidden',0,1,1,4,'b'), ('v','2','chapter','wrong cid',0,0,1,4,'c');`)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	Register(mux, db, true, nil)
	w := request(mux, "/api/chapterNames?channelID=channel&description=mat", "", "")
	if w.Code != 200 || w.Body.String() != `[{"description":"match"}]` {
		t.Fatalf("chapter: %d %s", w.Code, w.Body.String())
	}
	w = request(mux, "/api/segmentInfo?UUID="+strings.Repeat("a", 65), "", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"votes":3`) {
		t.Fatalf("info: %d %s", w.Code, w.Body.String())
	}
	_, err = db.Exec(`ALTER TABLE "sponsorTimes" ADD "userID" text, ADD views numeric DEFAULT 10,
		ADD "timeSubmitted" bigint DEFAULT 1600000000000, ADD category text DEFAULT 'sponsor', ADD service text DEFAULT 'YouTube';
		CREATE TEMP TABLE "lockCategories" ("videoID" text, category text, service text);
		UPDATE "sponsorTimes" SET "userID"=CASE WHEN votes=3 THEN 'a' ELSE 'b' END;
		INSERT INTO "sponsorTimes" ("userID","videoID","actionType",votes,locked) VALUES ('a','v','skip',-1,0), ('b','other','skip',-1,0)`)
	if err != nil {
		t.Fatal(err)
	}
	batch, err := (api{db: db, postgres: true}).reputationBatch(t.Context(), []string{"a", "b"})
	if err != nil || len(batch) != 2 || batch["a"]["downvotedSubmissions"] != 1 || batch["a"]["nonSelfDownvotedSubmissions"] != 0 || batch["b"]["nonSelfDownvotedSubmissions"] != 1 {
		t.Fatalf("reputation metrics by contributor: %v, %v", batch, err)
	}
}
