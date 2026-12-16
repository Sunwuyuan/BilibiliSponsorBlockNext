package rebsb

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	neturl "net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"bsb/goapi/internal/federation"

	_ "github.com/mattn/go-sqlite3"
)

var copyHeaderRE = regexp.MustCompile(`^COPY (public|private)\."?([A-Za-z_]+)"? \(([^)]+)\) FROM stdin;$`)

type Store struct {
	mu     sync.Mutex
	write  *sql.DB
	read   *sql.DB
	dbPath string
}

type ReplicaState struct {
	Epoch         string
	Cursor        string
	JournalCursor string
	IncludedTxs   []string
	LastSync      string
}

const storeSchema = `
PRAGMA busy_timeout=10000;
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;

CREATE TABLE IF NOT EXISTS "sponsorTimes" (
	"UUID" TEXT PRIMARY KEY,
	"videoID" TEXT NOT NULL DEFAULT '',
	cid TEXT NOT NULL DEFAULT '',
	"startTime" REAL NOT NULL DEFAULT 0,
	"endTime" REAL NOT NULL DEFAULT 0,
	votes INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	"incorrectVotes" INTEGER NOT NULL DEFAULT 1,
	"userID" TEXT NOT NULL DEFAULT '',
	"timeSubmitted" INTEGER NOT NULL DEFAULT 0,
	views INTEGER NOT NULL DEFAULT 0,
	category TEXT NOT NULL DEFAULT 'sponsor',
	service TEXT NOT NULL DEFAULT 'YouTube',
	"actionType" TEXT NOT NULL DEFAULT 'skip',
	"videoDuration" REAL NOT NULL DEFAULT 0,
	hidden INTEGER NOT NULL DEFAULT 0,
	reputation REAL NOT NULL DEFAULT 0,
	"shadowHidden" INTEGER NOT NULL DEFAULT 0,
	"hashedVideoID" TEXT NOT NULL DEFAULT '',
	"userAgent" TEXT NOT NULL DEFAULT '',
	description TEXT NOT NULL DEFAULT '',
	"ytbID" TEXT,
	"ytbSegmentUUID" TEXT,
	"portUUID" TEXT
);
CREATE INDEX IF NOT EXISTS st_video ON "sponsorTimes"("videoID");
CREATE INDEX IF NOT EXISTS st_user ON "sponsorTimes"("userID");
CREATE INDEX IF NOT EXISTS st_submitted ON "sponsorTimes"("timeSubmitted" DESC);

CREATE TABLE IF NOT EXISTS "portVideo" (
	"UUID" TEXT PRIMARY KEY,
	"bvID" TEXT NOT NULL DEFAULT '',
	"ytbID" TEXT NOT NULL DEFAULT '',
	"biliDuration" REAL NOT NULL DEFAULT 0,
	"ytbDuration" REAL NOT NULL DEFAULT 0,
	hidden INTEGER NOT NULL DEFAULT 0,
	votes INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	"userID" TEXT NOT NULL DEFAULT '',
	"timeSubmitted" INTEGER NOT NULL DEFAULT 0,
	"hashedBvID" TEXT NOT NULL DEFAULT '',
	"userAgent" TEXT,
	cid TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS pv_bvid ON "portVideo"("bvID");
CREATE INDEX IF NOT EXISTS pv_user ON "portVideo"("userID");

CREATE TABLE IF NOT EXISTS "userNames" (
	"userID" TEXT PRIMARY KEY,
	"userName" TEXT NOT NULL DEFAULT '',
	locked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS un_name ON "userNames"("userName");

CREATE TABLE IF NOT EXISTS "lockCategories" (
	id INTEGER PRIMARY KEY,
	"videoID" TEXT NOT NULL DEFAULT '',
	"userID" TEXT NOT NULL DEFAULT '',
	"actionType" TEXT NOT NULL DEFAULT 'skip',
	category TEXT NOT NULL DEFAULT '',
	"hashedVideoID" TEXT NOT NULL DEFAULT '',
	reason TEXT NOT NULL DEFAULT '',
	service TEXT NOT NULL DEFAULT 'YouTube',
	cid TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS lc_video ON "lockCategories"("videoID");

CREATE TABLE IF NOT EXISTS "vipUsers" (
	"userID" TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS warnings (
	"userID" TEXT NOT NULL,
	"issueTime" INTEGER NOT NULL,
	"issuerUserID" TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1,
	reason TEXT NOT NULL DEFAULT '',
	type INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY ("userID", "issueTime")
);

CREATE TABLE IF NOT EXISTS "shadowBannedUsers" (
	"userID" TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS config (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS mirror_view_fence (
	uuid TEXT PRIMARY KEY,
	through_id INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mirror_replica_state (
	k TEXT PRIMARY KEY,
	v TEXT NOT NULL
);
`

func OpenStore(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	absPath, err := filepath.Abs(filepath.Join(dir, "bridge.sqlite"))
	if err != nil {
		return nil, err
	}
	wURL := neturl.URL{Scheme: "file", Path: absPath, RawQuery: "_txlock=immediate&_busy_timeout=10000"}
	writeDB, err := sql.Open("sqlite3", wURL.String())
	if err != nil {
		return nil, err
	}
	writeDB.SetMaxOpenConns(1)
	if _, err := writeDB.Exec(storeSchema); err != nil {
		_ = writeDB.Close()
		return nil, err
	}
	rURL := neturl.URL{Scheme: "file", Path: absPath, RawQuery: "mode=ro&_busy_timeout=10000&_query_only=on"}
	readDB, err := sql.Open("sqlite3", rURL.String())
	if err != nil {
		_ = writeDB.Close()
		return nil, err
	}
	readDB.SetMaxOpenConns(4)
	return &Store{write: writeDB, read: readDB, dbPath: absPath}, nil
}

func (s *Store) ReadDB() *sql.DB { return s.read }

func (s *Store) Close() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var e1, e2 error
	if s.read != nil {
		e1 = s.read.Close()
	}
	if s.write != nil {
		e2 = s.write.Close()
	}
	return errors.Join(e1, e2)
}

func getStateVal(q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, ctx context.Context, key string) string {
	var v string
	_ = q.QueryRowContext(ctx, "SELECT v FROM mirror_replica_state WHERE k=?", key).Scan(&v)
	return v
}

func setStateVal(tx *sql.Tx, ctx context.Context, key, val string) error {
	_, err := tx.ExecContext(ctx, "INSERT INTO mirror_replica_state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", key, val)
	return err
}

func (s *Store) State(ctx context.Context) ReplicaState {
	var st ReplicaState
	st.Epoch = getStateVal(s.read, ctx, "epoch")
	st.Cursor = getStateVal(s.read, ctx, "cursor")
	st.JournalCursor = getStateVal(s.read, ctx, "journal_cursor")
	st.LastSync = getStateVal(s.read, ctx, "last_sync")
	if raw := getStateVal(s.read, ctx, "included_txs"); raw != "" {
		_ = json.Unmarshal([]byte(raw), &st.IncludedTxs)
	}
	return st
}

func (s *Store) MarkLastSync(ctx context.Context, ts string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.write.ExecContext(ctx, `INSERT INTO mirror_replica_state(k,v) VALUES('last_sync',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`, ts)
	_, _ = s.write.ExecContext(ctx, `INSERT INTO config(key,value) VALUES('updated',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, ts)
	return err
}

var importedPublicTables = map[string]map[string]bool{
	"sponsorTimes": {
		"UUID": true, "videoID": true, "cid": true, "startTime": true, "endTime": true,
		"votes": true, "locked": true, "incorrectVotes": true, "userID": true, "timeSubmitted": true,
		"views": true, "category": true, "service": true, "actionType": true, "videoDuration": true,
		"hidden": true, "reputation": true, "shadowHidden": true, "hashedVideoID": true,
		"userAgent": true, "description": true, "ytbID": true, "ytbSegmentUUID": true, "portUUID": true,
	},
	"portVideo": {
		"UUID": true, "bvID": true, "ytbID": true, "biliDuration": true, "ytbDuration": true,
		"hidden": true, "votes": true, "locked": true, "userID": true, "timeSubmitted": true,
		"hashedBvID": true, "userAgent": true, "cid": true,
	},
	"userNames": {
		"userID": true, "userName": true, "locked": true,
	},
	"lockCategories": {
		"id": true, "videoID": true, "userID": true, "actionType": true, "category": true,
		"hashedVideoID": true, "reason": true, "service": true, "cid": true,
	},
	"vipUsers": {
		"userID": true,
	},
	"warnings": {
		"userID": true, "issueTime": true, "issuerUserID": true, "enabled": true, "reason": true, "type": true,
	},
	"shadowBannedUsers": {
		"userID": true,
	},
	"config": {
		"key": true, "value": true,
	},
}

func unescapeCopyField(s string) (any, error) {
	if s == `\N` {
		return nil, nil
	}
	if !strings.ContainsRune(s, '\\') {
		return s, nil
	}
	var b strings.Builder
	b.Grow(len(s))
	for len(s) > 0 {
		if s[0] != '\\' {
			b.WriteByte(s[0])
			s = s[1:]
			continue
		}
		if len(s) >= 2 {
			switch s[1] {
			case 'n':
				b.WriteByte('\n')
				s = s[2:]
				continue
			case 'r':
				b.WriteByte('\r')
				s = s[2:]
				continue
			case 't':
				b.WriteByte('\t')
				s = s[2:]
				continue
			case '\\':
				b.WriteByte('\\')
				s = s[2:]
				continue
			}
		}
		r, _, tail, err := strconv.UnquoteChar(s, '"')
		if err != nil {
			return nil, err
		}
		b.WriteRune(r)
		s = tail
	}
	return b.String(), nil
}

func (s *Store) ImportSnapshotGzip(ctx context.Context, snap SnapshotManifest, gzPath string, journal *federation.BridgeJournal) error {
	f, err := os.Open(gzPath)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()

	s.mu.Lock()
	err = func() error {
		tx, err := s.write.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()

		for _, tbl := range []string{"sponsorTimes", "portVideo", "userNames", "lockCategories", "vipUsers", "warnings", "shadowBannedUsers", "config", "mirror_view_fence"} {
			if _, err := tx.ExecContext(ctx, `DELETE FROM "`+tbl+`"`); err != nil {
				return err
			}
		}

		reader := bufio.NewReaderSize(gz, 256<<10)
		var activeStmt *sql.Stmt
		var activeIndices []int
		var totalCols int
		skipping := false

		closeStmt := func() error {
			if activeStmt == nil {
				return nil
			}
			cErr := activeStmt.Close()
			activeStmt = nil
			return cErr
		}
		defer func() { _ = closeStmt() }()

		for {
			if err := ctx.Err(); err != nil {
				return err
			}
			line, readErr := reader.ReadString('\n')
			if readErr != nil && readErr != io.EOF {
				return readErr
			}
			if len(line) == 0 && readErr == io.EOF {
				break
			}
			line = strings.TrimRight(line, "\r\n")

			if activeStmt == nil && !skipping {
				if !strings.HasPrefix(line, "COPY ") {
					if readErr == io.EOF {
						break
					}
					continue
				}
				m := copyHeaderRE.FindStringSubmatch(line)
				if m == nil {
					return fmt.Errorf("unrecognized COPY header: %s", line)
				}
				schemaName, tableName, rawCols := m[1], m[2], m[3]
				allowedCols := importedPublicTables[tableName]
				if schemaName != "public" || allowedCols == nil {
					skipping = true
					continue
				}
				parts := strings.Split(rawCols, ",")
				totalCols = len(parts)
				activeIndices = activeIndices[:0]
				var insertCols []string
				var marks []string
				for i, rawCol := range parts {
					col := strings.Trim(strings.TrimSpace(rawCol), `"`)
					if allowedCols[col] {
						activeIndices = append(activeIndices, i)
						insertCols = append(insertCols, `"`+col+`"`)
						marks = append(marks, "?")
					}
				}
				if len(insertCols) == 0 {
					skipping = true
					continue
				}
				q := `INSERT OR REPLACE INTO "` + tableName + `" (` + strings.Join(insertCols, ",") + `) VALUES (` + strings.Join(marks, ",") + `)`
				activeStmt, err = tx.PrepareContext(ctx, q)
				if err != nil {
					return err
				}
				continue
			}

			if line == `\.` {
				if err := closeStmt(); err != nil {
					return err
				}
				skipping = false
				if readErr == io.EOF {
					break
				}
				continue
			}
			if skipping {
				if readErr == io.EOF {
					return errors.New("unexpected EOF inside skipped COPY block")
				}
				continue
			}

			fields := strings.Split(line, "\t")
			if len(fields) != totalCols {
				return fmt.Errorf("COPY column count mismatch: got %d, want %d", len(fields), totalCols)
			}
			args := make([]any, len(activeIndices))
			for idx, colPos := range activeIndices {
				val, uErr := unescapeCopyField(fields[colPos])
				if uErr != nil {
					return uErr
				}
				args[idx] = val
			}
			if _, err := activeStmt.ExecContext(ctx, args...); err != nil {
				return err
			}
			if readErr == io.EOF {
				return errors.New("unexpected EOF inside active COPY block")
			}
		}

		if activeStmt != nil || skipping {
			return errors.New("unterminated COPY block in snapshot")
		}

		incRaw, _ := json.Marshal(snap.Included)
		if err := setStateVal(tx, ctx, "epoch", snap.Epoch); err != nil {
			return err
		}
		if err := setStateVal(tx, ctx, "cursor", snap.Cursor); err != nil {
			return err
		}
		if err := setStateVal(tx, ctx, "included_txs", string(incRaw)); err != nil {
			return err
		}
		if err := setStateVal(tx, ctx, "journal_cursor", ""); err != nil {
			return err
		}
		nowISO := time.Now().UTC().Format(time.RFC3339)
		if err := setStateVal(tx, ctx, "last_sync", nowISO); err != nil {
			return err
		}
		_, _ = tx.ExecContext(ctx, `INSERT INTO config(key,value) VALUES('updated',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, nowISO)
		return tx.Commit()
	}()
	s.mu.Unlock()
	if err != nil {
		return err
	}
	return s.SyncFullJournal(ctx, journal, snap.CreatedAt, snap.Cursor)
}

func (s *Store) loadShadowBanned(ctx context.Context) (map[string]bool, error) {
	banned := map[string]bool{}
	rows, err := s.read.QueryContext(ctx, `SELECT "userID" FROM "shadowBannedUsers"`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var u string
		if err := rows.Scan(&u); err != nil {
			return nil, err
		}
		banned[u] = true
	}
	return banned, rows.Err()
}

func (s *Store) SyncFullJournal(ctx context.Context, journal *federation.BridgeJournal, createdAtISO, targetCursor string) error {
	if journal == nil {
		return nil
	}
	banned, err := s.loadShadowBanned(ctx)
	if err != nil {
		return err
	}
	now := time.Now().UnixMilli()
	snapAt := now
	if t, tErr := time.Parse(time.RFC3339Nano, createdAtISO); tErr == nil && t.UnixMilli() > 0 {
		snapAt = t.UnixMilli()
	}

	activeSegs, err := journal.ActiveObjects("segment")
	if err != nil {
		return err
	}
	activePorts, err := journal.ActiveObjects("port")
	if err != nil {
		return err
	}
	activeNames, err := journal.ActiveObjects("name")
	if err != nil {
		return err
	}

	var batch *federation.BridgeBatch
	flushIfNeeded := func(force bool) error {
		if batch == nil {
			return nil
		}
		if !force && batch.Appended() < 5000 {
			return nil
		}
		cErr := batch.Commit()
		batch = nil
		return cErr
	}
	ensureBatch := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if batch != nil {
			return nil
		}
		var bErr error
		batch, bErr = journal.BeginBatch()
		return bErr
	}
	defer func() {
		if batch != nil {
			batch.Rollback()
		}
	}()

	// 1. Segments in chronological submission order.
	segRows, err := s.read.QueryContext(ctx, `SELECT "UUID","userID","videoID",cid,"startTime","endTime",category,"actionType",votes,hidden,"shadowHidden","timeSubmitted",service FROM "sponsorTimes" ORDER BY "timeSubmitted" ASC, "UUID" ASC`)
	if err != nil {
		return err
	}
	for segRows.Next() {
		var id, user, video, cid, cat, action, svc string
		var start, end float64
		var votes, hidden, shadow, subAt int64
		if err := segRows.Scan(&id, &user, &video, &cid, &start, &end, &cat, &action, &votes, &hidden, &shadow, &subAt, &svc); err != nil {
			segRows.Close()
			return err
		}
		if (svc == "" || svc == "YouTube") && hidden == 0 && shadow == 0 && votes > -2 && !banned[user] {
			if err := ensureBatch(); err != nil {
				segRows.Close()
				return err
			}
			at := subAt
			if at <= 0 {
				at = snapAt
			}
			if _, err := batch.ObserveSegment(user, at, id, video, cid, start, end, cat, action, votes); err != nil {
				segRows.Close()
				return err
			}
			delete(activeSegs, id)
			if err := flushIfNeeded(false); err != nil {
				segRows.Close()
				return err
			}
		}
	}
	if err := segRows.Err(); err != nil {
		segRows.Close()
		return err
	}
	segRows.Close()

	for id, oldUser := range activeSegs {
		if err := ensureBatch(); err != nil {
			return err
		}
		if _, err := batch.ObserveWithdraw(oldUser, now, id); err != nil {
			return err
		}
		if err := flushIfNeeded(false); err != nil {
			return err
		}
	}

	// 2. Ports in chronological submission order.
	portRows, err := s.read.QueryContext(ctx, `SELECT "UUID","userID","bvID","ytbID",cid,votes,hidden,"timeSubmitted" FROM "portVideo" ORDER BY "timeSubmitted" ASC, "UUID" ASC`)
	if err != nil {
		return err
	}
	for portRows.Next() {
		var id, user, bvid, ytid, cid string
		var votes, hidden, subAt int64
		if err := portRows.Scan(&id, &user, &bvid, &ytid, &cid, &votes, &hidden, &subAt); err != nil {
			portRows.Close()
			return err
		}
		if hidden == 0 && votes > -2 && !banned[user] {
			if err := ensureBatch(); err != nil {
				portRows.Close()
				return err
			}
			at := subAt
			if at <= 0 {
				at = snapAt
			}
			if _, err := batch.ObservePort(user, at, id, bvid, ytid, cid, votes); err != nil {
				portRows.Close()
				return err
			}
			delete(activePorts, id)
			if err := flushIfNeeded(false); err != nil {
				portRows.Close()
				return err
			}
		}
	}
	if err := portRows.Err(); err != nil {
		portRows.Close()
		return err
	}
	portRows.Close()

	for id, oldUser := range activePorts {
		if err := ensureBatch(); err != nil {
			return err
		}
		if _, err := batch.ObserveUnport(oldUser, now, id); err != nil {
			return err
		}
		if err := flushIfNeeded(false); err != nil {
			return err
		}
	}

	// 3. Usernames ordered by first activity or userID.
	nameRows, err := s.read.QueryContext(ctx, `SELECT u."userID",u."userName",COALESCE((SELECT MIN(s."timeSubmitted") FROM "sponsorTimes" s WHERE s."userID"=u."userID" AND s."timeSubmitted">0),0) AS first_at FROM "userNames" u ORDER BY first_at ASC, u."userID" ASC`)
	if err != nil {
		return err
	}
	for nameRows.Next() {
		var user, uname string
		var firstAt int64
		if err := nameRows.Scan(&user, &uname, &firstAt); err != nil {
			nameRows.Close()
			return err
		}
		if uname != "" && !banned[user] {
			if err := ensureBatch(); err != nil {
				nameRows.Close()
				return err
			}
			at := firstAt
			if at <= 0 {
				at = snapAt
			}
			if _, err := batch.ObserveName(user, at, uname); err != nil {
				nameRows.Close()
				return err
			}
			delete(activeNames, user)
			if err := flushIfNeeded(false); err != nil {
				nameRows.Close()
				return err
			}
		}
	}
	if err := nameRows.Err(); err != nil {
		nameRows.Close()
		return err
	}
	nameRows.Close()

	for oldUser := range activeNames {
		if err := ensureBatch(); err != nil {
			return err
		}
		if _, err := batch.ObserveName(oldUser, now, ""); err != nil {
			return err
		}
		if err := flushIfNeeded(false); err != nil {
			return err
		}
	}

	if err := flushIfNeeded(true); err != nil {
		return err
	}

	s.mu.Lock()
	_, err = s.write.ExecContext(ctx, `INSERT INTO mirror_replica_state(k,v) VALUES('journal_cursor',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`, targetCursor)
	s.mu.Unlock()
	return err
}

type viewDelta struct {
	UUID  string `json:"uuid"`
	Delta string `json:"delta"`
	ID    string `json:"id"`
}

type rowChange struct {
	Table   string      `json:"table"`
	Action  string      `json:"action"`
	Old     *string     `json:"old"`
	Row     *string     `json:"row"`
	Through string      `json:"through"`
	Views   []viewDelta `json:"views"`
}

func decodeJSONMap(raw string) (map[string]any, error) {
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		return nil, err
	}
	return m, nil
}

func strField(m map[string]any, k string) string {
	switch v := m[k].(type) {
	case nil:
		return ""
	case string:
		return v
	case json.Number:
		return v.String()
	default:
		return fmt.Sprint(v)
	}
}

func nullableStrField(m map[string]any, k string) any {
	if m[k] == nil {
		return nil
	}
	return strField(m, k)
}

func intField(m map[string]any, k string) int64 {
	switch v := m[k].(type) {
	case nil:
		return 0
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return n
		}
		f, _ := v.Float64()
		return int64(f)
	case string:
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			return n
		}
		f, _ := strconv.ParseFloat(v, 64)
		return int64(f)
	case float64:
		return int64(v)
	case bool:
		if v {
			return 1
		}
		return 0
	}
	return 0
}

func floatField(m map[string]any, k string) float64 {
	switch v := m[k].(type) {
	case nil:
		return 0
	case json.Number:
		f, _ := v.Float64()
		return f
	case string:
		f, _ := strconv.ParseFloat(v, 64)
		return f
	case float64:
		return v
	}
	return 0
}

func parseSeq(s string) (int64, error) {
	if s == "" {
		return 0, nil
	}
	return strconv.ParseInt(s, 10, 64)
}

type journalTodo struct {
	segUUIDs  map[string]string // uuid -> fallback user
	portUUIDs map[string]string // uuid -> fallback user
	nameUsers map[string]bool
	banUsers  map[string]bool
}

func (s *Store) ApplyTransaction(ctx context.Context, journal *federation.BridgeJournal, epoch, seqStr, txID, payload, digest string) (int, error) {
	if sha256Hex([]byte(payload)) != digest {
		return 0, errors.New("incremental change digest mismatch")
	}
	dec := json.NewDecoder(bytes.NewReader([]byte(payload)))
	var changes []rowChange
	if err := dec.Decode(&changes); err != nil {
		return 0, err
	}
	seq, err := parseSeq(seqStr)
	if err != nil || seq <= 0 {
		return 0, fmt.Errorf("invalid replication sequence: %q", seqStr)
	}

	todo := journalTodo{
		segUUIDs:  map[string]string{},
		portUUIDs: map[string]string{},
		nameUsers: map[string]bool{},
		banUsers:  map[string]bool{},
	}

	s.mu.Lock()
	skipped := false
	err = func() error {
		tx, err := s.write.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()

		if curEpoch := getStateVal(tx, ctx, "epoch"); curEpoch != epoch {
			return errors.New("epoch mismatch during apply")
		}
		curSeq, _ := parseSeq(getStateVal(tx, ctx, "cursor"))
		if seq <= curSeq {
			skipped = true
			return nil
		}
		if seq != curSeq+1 {
			return fmt.Errorf("replication sequence gap: got %d, want %d", seq, curSeq+1)
		}

		var included []string
		if raw := getStateVal(tx, ctx, "included_txs"); raw != "" {
			_ = json.Unmarshal([]byte(raw), &included)
		}
		if slices.Contains(included, txID) {
			included = slices.DeleteFunc(included, func(v string) bool { return v == txID })
			incRaw, _ := json.Marshal(included)
			if err := setStateVal(tx, ctx, "included_txs", string(incRaw)); err != nil {
				return err
			}
			if err := setStateVal(tx, ctx, "cursor", seqStr); err != nil {
				return err
			}
			if err := setStateVal(tx, ctx, "journal_cursor", seqStr); err != nil {
				return err
			}
			skipped = true
			return tx.Commit()
		}

		for _, ch := range changes {
			if ch.Action == "VIEWS" {
				if ch.Table != "public.sponsorTimes" {
					continue
				}
				for _, vd := range ch.Views {
					vid, e1 := parseSeq(vd.ID)
					delta, e2 := parseSeq(vd.Delta)
					if vd.UUID == "" || e1 != nil || e2 != nil || vid <= 0 || delta == 0 {
						continue
					}
					var fence int64
					_ = tx.QueryRowContext(ctx, "SELECT through_id FROM mirror_view_fence WHERE uuid=?", vd.UUID).Scan(&fence)
					if vid <= fence {
						continue
					}
					if _, err := tx.ExecContext(ctx, `UPDATE "sponsorTimes" SET views=MAX(0,views+?) WHERE "UUID"=?`, delta, vd.UUID); err != nil {
						return err
					}
					if _, err := tx.ExecContext(ctx, `INSERT INTO mirror_view_fence(uuid,through_id) VALUES(?,?) ON CONFLICT(uuid) DO UPDATE SET through_id=MAX(mirror_view_fence.through_id,excluded.through_id)`, vd.UUID, vid); err != nil {
						return err
					}
				}
				continue
			}

			if ch.Old == nil || (ch.Action != "UPDATE" && ch.Action != "DELETE") {
				return fmt.Errorf("unexpected change action %q on %s", ch.Action, ch.Table)
			}
			oldKey, err := decodeJSONMap(*ch.Old)
			if err != nil {
				return err
			}
			var rowData map[string]any
			if ch.Row != nil {
				rowData, err = decodeJSONMap(*ch.Row)
				if err != nil {
					return err
				}
			}

			switch ch.Table {
			case "public.sponsorTimes":
				id := strField(oldKey, "UUID")
				var prevUser string
				_ = tx.QueryRowContext(ctx, `SELECT "userID" FROM "sponsorTimes" WHERE "UUID"=?`, id).Scan(&prevUser)
				if ch.Through != "" {
					if th, tErr := parseSeq(ch.Through); tErr == nil && th > 0 {
						_, _ = tx.ExecContext(ctx, `INSERT INTO mirror_view_fence(uuid,through_id) VALUES(?,?) ON CONFLICT(uuid) DO UPDATE SET through_id=MAX(mirror_view_fence.through_id,excluded.through_id)`, id, th)
					}
				}
				if rowData == nil {
					if _, err := tx.ExecContext(ctx, `DELETE FROM "sponsorTimes" WHERE "UUID"=?`, id); err != nil {
						return err
					}
					todo.segUUIDs[id] = prevUser
				} else {
					newID := strField(rowData, "UUID")
					if newID != id && id != "" {
						_, _ = tx.ExecContext(ctx, `DELETE FROM "sponsorTimes" WHERE "UUID"=?`, id)
						todo.segUUIDs[id] = prevUser
					}
					if _, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO "sponsorTimes" ("UUID","videoID",cid,"startTime","endTime",votes,locked,"incorrectVotes","userID","timeSubmitted",views,category,service,"actionType","videoDuration",hidden,reputation,"shadowHidden","hashedVideoID","userAgent",description,"ytbID","ytbSegmentUUID","portUUID") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
						newID, strField(rowData, "videoID"), strField(rowData, "cid"),
						floatField(rowData, "startTime"), floatField(rowData, "endTime"),
						intField(rowData, "votes"), intField(rowData, "locked"), intField(rowData, "incorrectVotes"),
						strField(rowData, "userID"), intField(rowData, "timeSubmitted"), intField(rowData, "views"),
						strField(rowData, "category"), strField(rowData, "service"), strField(rowData, "actionType"),
						floatField(rowData, "videoDuration"), intField(rowData, "hidden"), floatField(rowData, "reputation"),
						intField(rowData, "shadowHidden"), strField(rowData, "hashedVideoID"),
						strField(rowData, "userAgent"), strField(rowData, "description"),
						nullableStrField(rowData, "ytbID"), nullableStrField(rowData, "ytbSegmentUUID"), nullableStrField(rowData, "portUUID"),
					); err != nil {
						return err
					}
					todo.segUUIDs[newID] = strField(rowData, "userID")
				}

			case "public.portVideo":
				id := strField(oldKey, "UUID")
				var prevUser string
				_ = tx.QueryRowContext(ctx, `SELECT "userID" FROM "portVideo" WHERE "UUID"=?`, id).Scan(&prevUser)
				if rowData == nil {
					if _, err := tx.ExecContext(ctx, `DELETE FROM "portVideo" WHERE "UUID"=?`, id); err != nil {
						return err
					}
					todo.portUUIDs[id] = prevUser
				} else {
					newID := strField(rowData, "UUID")
					if newID != id && id != "" {
						_, _ = tx.ExecContext(ctx, `DELETE FROM "portVideo" WHERE "UUID"=?`, id)
						todo.portUUIDs[id] = prevUser
					}
					if _, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO "portVideo" ("UUID","bvID","ytbID","biliDuration","ytbDuration",hidden,votes,locked,"userID","timeSubmitted","hashedBvID","userAgent",cid) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
						newID, strField(rowData, "bvID"), strField(rowData, "ytbID"),
						floatField(rowData, "biliDuration"), floatField(rowData, "ytbDuration"),
						intField(rowData, "hidden"), intField(rowData, "votes"), intField(rowData, "locked"),
						strField(rowData, "userID"), intField(rowData, "timeSubmitted"),
						strField(rowData, "hashedBvID"), nullableStrField(rowData, "userAgent"), strField(rowData, "cid"),
					); err != nil {
						return err
					}
					todo.portUUIDs[newID] = strField(rowData, "userID")
				}

			case "public.userNames":
				uid := strField(oldKey, "userID")
				if rowData == nil {
					if _, err := tx.ExecContext(ctx, `DELETE FROM "userNames" WHERE "userID"=?`, uid); err != nil {
						return err
					}
					todo.nameUsers[uid] = true
				} else {
					newUID := strField(rowData, "userID")
					if newUID != uid && uid != "" {
						_, _ = tx.ExecContext(ctx, `DELETE FROM "userNames" WHERE "userID"=?`, uid)
						todo.nameUsers[uid] = true
					}
					if _, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO "userNames" ("userID","userName",locked) VALUES (?,?,?)`,
						newUID, strField(rowData, "userName"), intField(rowData, "locked")); err != nil {
						return err
					}
					todo.nameUsers[newUID] = true
				}

			case "public.shadowBannedUsers":
				uid := strField(oldKey, "userID")
				if rowData == nil {
					_, err := tx.ExecContext(ctx, `DELETE FROM "shadowBannedUsers" WHERE "userID"=?`, uid)
					if err != nil {
						return err
					}
					todo.banUsers[uid] = true
				} else {
					newUID := strField(rowData, "userID")
					if _, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO "shadowBannedUsers" ("userID") VALUES (?)`, newUID); err != nil {
						return err
					}
					todo.banUsers[newUID] = true
				}

			case "public.lockCategories":
				id := intField(oldKey, "id")
				if rowData == nil {
					_, _ = tx.ExecContext(ctx, `DELETE FROM "lockCategories" WHERE id=?`, id)
				} else {
					_, _ = tx.ExecContext(ctx, `INSERT OR REPLACE INTO "lockCategories" (id,"videoID","userID","actionType",category,"hashedVideoID",reason,service,cid) VALUES (?,?,?,?,?,?,?,?,?)`,
						intField(rowData, "id"), strField(rowData, "videoID"), strField(rowData, "userID"),
						strField(rowData, "actionType"), strField(rowData, "category"), strField(rowData, "hashedVideoID"),
						strField(rowData, "reason"), strField(rowData, "service"), strField(rowData, "cid"))
				}

			case "public.vipUsers":
				uid := strField(oldKey, "userID")
				if rowData == nil {
					_, _ = tx.ExecContext(ctx, `DELETE FROM "vipUsers" WHERE "userID"=?`, uid)
				} else {
					_, _ = tx.ExecContext(ctx, `INSERT OR REPLACE INTO "vipUsers" ("userID") VALUES (?)`, strField(rowData, "userID"))
				}

			case "public.warnings":
				uid, issue := strField(oldKey, "userID"), intField(oldKey, "issueTime")
				if rowData == nil {
					_, _ = tx.ExecContext(ctx, `DELETE FROM warnings WHERE "userID"=? AND "issueTime"=?`, uid, issue)
				} else {
					_, _ = tx.ExecContext(ctx, `INSERT OR REPLACE INTO warnings ("userID","issueTime","issuerUserID",enabled,reason,type) VALUES (?,?,?,?,?,?)`,
						strField(rowData, "userID"), intField(rowData, "issueTime"), strField(rowData, "issuerUserID"),
						intField(rowData, "enabled"), strField(rowData, "reason"), intField(rowData, "type"))
				}

			case "public.config":
				k := strField(oldKey, "key")
				if k == "version" {
					continue
				}
				if rowData == nil {
					_, _ = tx.ExecContext(ctx, `DELETE FROM config WHERE key=?`, k)
				} else if rk := strField(rowData, "key"); rk != "version" {
					_, _ = tx.ExecContext(ctx, `INSERT OR REPLACE INTO config (key,value) VALUES (?,?)`, rk, strField(rowData, "value"))
				}
			}
		}

		if err := setStateVal(tx, ctx, "cursor", seqStr); err != nil {
			return err
		}
		return tx.Commit()
	}()
	s.mu.Unlock()
	if err != nil || skipped {
		return 0, err
	}

	appended, err := s.projectTodoToJournal(ctx, journal, todo)
	if err != nil {
		return 0, err
	}
	s.mu.Lock()
	_, err = s.write.ExecContext(ctx, `INSERT INTO mirror_replica_state(k,v) VALUES('journal_cursor',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`, seqStr)
	s.mu.Unlock()
	return appended, err
}

func (s *Store) projectTodoToJournal(ctx context.Context, journal *federation.BridgeJournal, todo journalTodo) (int, error) {
	if journal == nil || (len(todo.segUUIDs) == 0 && len(todo.portUUIDs) == 0 && len(todo.nameUsers) == 0 && len(todo.banUsers) == 0) {
		return 0, nil
	}
	// Expand shadow-ban changes into their owned segments, ports, and names.
	for u := range todo.banUsers {
		if u == "" {
			continue
		}
		todo.nameUsers[u] = true
		rs, err := s.read.QueryContext(ctx, `SELECT "UUID" FROM "sponsorTimes" WHERE "userID"=?`, u)
		if err == nil {
			for rs.Next() {
				var id string
				if rs.Scan(&id) == nil {
					todo.segUUIDs[id] = u
				}
			}
			rs.Close()
		}
		prs, err := s.read.QueryContext(ctx, `SELECT "UUID" FROM "portVideo" WHERE "userID"=?`, u)
		if err == nil {
			for prs.Next() {
				var id string
				if prs.Scan(&id) == nil {
					todo.portUUIDs[id] = u
				}
			}
			prs.Close()
		}
	}

	banned, err := s.loadShadowBanned(ctx)
	if err != nil {
		return 0, err
	}
	now := time.Now().UnixMilli()
	batch, err := journal.BeginBatch()
	if err != nil {
		return 0, err
	}
	defer func() {
		if batch != nil {
			batch.Rollback()
		}
	}()

	for id, fallbackUser := range todo.segUUIDs {
		var user, video, cid, cat, action, svc string
		var start, end float64
		var votes, hidden, shadow, subAt int64
		qErr := s.read.QueryRowContext(ctx, `SELECT "userID","videoID",cid,"startTime","endTime",category,"actionType",votes,hidden,"shadowHidden","timeSubmitted",service FROM "sponsorTimes" WHERE "UUID"=?`, id).
			Scan(&user, &video, &cid, &start, &end, &cat, &action, &votes, &hidden, &shadow, &subAt, &svc)
		if errors.Is(qErr, sql.ErrNoRows) {
			if fallbackUser != "" {
				if _, err := batch.ObserveWithdraw(fallbackUser, now, id); err != nil {
					return 0, err
				}
			}
			continue
		}
		if qErr != nil {
			return 0, qErr
		}
		if (svc == "" || svc == "YouTube") && hidden == 0 && shadow == 0 && votes > -2 && !banned[user] {
			at := subAt
			if at <= 0 {
				at = now
			}
			if _, err := batch.ObserveSegment(user, at, id, video, cid, start, end, cat, action, votes); err != nil {
				return 0, err
			}
		} else {
			if _, err := batch.ObserveWithdraw(user, now, id); err != nil {
				return 0, err
			}
		}
	}

	for id, fallbackUser := range todo.portUUIDs {
		var user, bvid, ytid, cid string
		var votes, hidden, subAt int64
		qErr := s.read.QueryRowContext(ctx, `SELECT "userID","bvID","ytbID",cid,votes,hidden,"timeSubmitted" FROM "portVideo" WHERE "UUID"=?`, id).
			Scan(&user, &bvid, &ytid, &cid, &votes, &hidden, &subAt)
		if errors.Is(qErr, sql.ErrNoRows) {
			if fallbackUser != "" {
				if _, err := batch.ObserveUnport(fallbackUser, now, id); err != nil {
					return 0, err
				}
			}
			continue
		}
		if qErr != nil {
			return 0, qErr
		}
		if hidden == 0 && votes > -2 && !banned[user] {
			at := subAt
			if at <= 0 {
				at = now
			}
			if _, err := batch.ObservePort(user, at, id, bvid, ytid, cid, votes); err != nil {
				return 0, err
			}
		} else {
			if _, err := batch.ObserveUnport(user, now, id); err != nil {
				return 0, err
			}
		}
	}

	for uid := range todo.nameUsers {
		if uid == "" {
			continue
		}
		var uname string
		qErr := s.read.QueryRowContext(ctx, `SELECT "userName" FROM "userNames" WHERE "userID"=?`, uid).Scan(&uname)
		if errors.Is(qErr, sql.ErrNoRows) || banned[uid] {
			if _, err := batch.ObserveName(uid, now, ""); err != nil {
				return 0, err
			}
			continue
		}
		if qErr != nil {
			return 0, qErr
		}
		if _, err := batch.ObserveName(uid, now, uname); err != nil {
			return 0, err
		}
	}

	appended := batch.Appended()
	err = batch.Commit()
	batch = nil
	return appended, err
}
