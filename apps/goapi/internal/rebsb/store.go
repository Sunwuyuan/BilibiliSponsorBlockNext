package rebsb

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"bsb/goapi/internal/federation"
)

// DefaultSinceMs is immediately after the last pre-fork shared record between
// bsb.prts.cc and bsb.wuyuan.dev (2026-12-04 05:10:58.911 UTC+8, ms=1796332258911).
// Records before this cutoff are treated as already shared historical data and skipped.
const DefaultSinceMs int64 = 1796332258912

var copyHeaderRE = regexp.MustCompile(`^COPY (public|private)\."?([A-Za-z_]+)"? \(([^)]+)\) FROM stdin;$`)

type ReplicaState struct {
	Epoch       string
	Cursor      string
	IncludedTxs []string
	LastSync    string
}

func ReadReplicaState(journal *federation.BridgeJournal) ReplicaState {
	if journal == nil {
		return ReplicaState{}
	}
	var st ReplicaState
	st.Epoch = journal.GetSetting("mirror_epoch")
	st.Cursor = journal.GetSetting("mirror_cursor")
	st.LastSync = journal.GetSetting("mirror_last_sync")
	if raw := journal.GetSetting("mirror_included_txs"); raw != "" {
		_ = json.Unmarshal([]byte(raw), &st.IncludedTxs)
	}
	return st
}

func unescapeCopyField(s string) (string, bool, error) {
	if s == `\N` {
		return "", false, nil
	}
	if !strings.ContainsRune(s, '\\') {
		return s, true, nil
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
			return "", false, err
		}
		b.WriteRune(r)
		s = tail
	}
	return b.String(), true, nil
}

type snapSegment struct {
	uuid         string
	videoID      string
	cid          string
	start        float64
	end          float64
	votes        int64
	userID       string
	submittedAt  int64
	category     string
	service      string
	action       string
	hidden       int64
	shadowHidden int64
	views        *int64
	duration     float64
}

// PostgreSQL NUMERIC retains a decimal scale in both COPY and to_jsonb.
// Accept integer values such as 3.000 without rounding fractional counts.
func parseViews(raw string) (*int64, error) {
	whole, fraction, _ := strings.Cut(raw, ".")
	n, err := strconv.ParseInt(whole, 10, 64)
	if err != nil || n < 0 || strings.Trim(fraction, "0") != "" {
		return nil, errors.New("invalid views baseline")
	}
	return &n, nil
}

type snapPort struct {
	uuid        string
	bvID        string
	ytbID       string
	cid         string
	votes       int64
	hidden      int64
	userID      string
	submittedAt int64
}

// ImportSnapshotGzip streams an upstream business.sql.gz PostgreSQL COPY dump on the fly
// without materializing any replica tables on disk, filtering to records at or after sinceMs
// and staging only delta federation events into the transient BridgeJournal spool.
func ImportSnapshotGzip(ctx context.Context, journal *federation.BridgeJournal, snap SnapshotManifest, gzPath string, sinceMs int64) error {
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

	var segs []snapSegment
	var ports []snapPort
	names := map[string]string{}
	banned := map[string]bool{}

	reader := bufio.NewReaderSize(gz, 256<<10)
	activeTable := ""
	totalCols := 0
	colIdx := map[string]int{}
	skipping := false

	getStr := func(fields []string, name string) (string, error) {
		idx, ok := colIdx[name]
		if !ok || idx >= len(fields) {
			return "", nil
		}
		v, ok, err := unescapeCopyField(fields[idx])
		if err != nil || !ok {
			return "", err
		}
		return v, nil
	}
	getInt := func(fields []string, name string) int64 {
		idx, ok := colIdx[name]
		if !ok || idx >= len(fields) || fields[idx] == `\N` {
			return 0
		}
		if n, err := strconv.ParseInt(fields[idx], 10, 64); err == nil {
			return n
		}
		fv, _ := strconv.ParseFloat(fields[idx], 64)
		return int64(fv)
	}
	getFloat := func(fields []string, name string) float64 {
		idx, ok := colIdx[name]
		if !ok || idx >= len(fields) || fields[idx] == `\N` {
			return 0
		}
		fv, _ := strconv.ParseFloat(fields[idx], 64)
		return fv
	}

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

		if activeTable == "" && !skipping {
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
			if schemaName != "public" || (tableName != "sponsorTimes" && tableName != "portVideo" && tableName != "userNames" && tableName != "shadowBannedUsers") {
				skipping = true
				continue
			}
			parts := strings.Split(rawCols, ",")
			totalCols = len(parts)
			colIdx = make(map[string]int, len(parts))
			for i, rawCol := range parts {
				col := strings.Trim(strings.TrimSpace(rawCol), `"`)
				colIdx[col] = i
			}
			activeTable = tableName
			continue
		}

		if line == `\.` {
			activeTable = ""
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
			return fmt.Errorf("COPY column count mismatch on %s: got %d, want %d", activeTable, len(fields), totalCols)
		}

		switch activeTable {
		case "sponsorTimes":
			submitted := getInt(fields, "timeSubmitted")
			if sinceMs > 0 && submitted < sinceMs {
				continue
			}
			id, e1 := getStr(fields, "UUID")
			vid, e2 := getStr(fields, "videoID")
			cid, e3 := getStr(fields, "cid")
			uid, e4 := getStr(fields, "userID")
			cat, e5 := getStr(fields, "category")
			svc, e6 := getStr(fields, "service")
			act, e7 := getStr(fields, "actionType")
			if err := errors.Join(e1, e2, e3, e4, e5, e6, e7); err != nil {
				return err
			}
			var views *int64
			if idx, ok := colIdx["views"]; ok && fields[idx] != `\N` {
				value, err := parseViews(fields[idx])
				if err != nil {
					return fmt.Errorf("snapshot %s: %w", id, err)
				}
				views = value
			}
			segs = append(segs, snapSegment{
				views: views, duration: getFloat(fields, "videoDuration"),
				uuid: id, videoID: vid, cid: cid,
				start: getFloat(fields, "startTime"), end: getFloat(fields, "endTime"),
				votes: getInt(fields, "votes"), userID: uid, submittedAt: submitted,
				category: cat, service: svc, action: act,
				hidden: getInt(fields, "hidden"), shadowHidden: getInt(fields, "shadowHidden"),
			})
		case "portVideo":
			submitted := getInt(fields, "timeSubmitted")
			if sinceMs > 0 && submitted < sinceMs {
				continue
			}
			id, e1 := getStr(fields, "UUID")
			bv, e2 := getStr(fields, "bvID")
			yt, e3 := getStr(fields, "ytbID")
			cid, e4 := getStr(fields, "cid")
			uid, e5 := getStr(fields, "userID")
			if err := errors.Join(e1, e2, e3, e4, e5); err != nil {
				return err
			}
			ports = append(ports, snapPort{
				uuid: id, bvID: bv, ytbID: yt, cid: cid,
				votes: getInt(fields, "votes"), hidden: getInt(fields, "hidden"),
				userID: uid, submittedAt: submitted,
			})
		case "userNames":
			uid, e1 := getStr(fields, "userID")
			uname, e2 := getStr(fields, "userName")
			if err := errors.Join(e1, e2); err != nil {
				return err
			}
			if uid != "" && uname != "" {
				names[uid] = uname
			}
		case "shadowBannedUsers":
			uid, err := getStr(fields, "userID")
			if err != nil {
				return err
			}
			if uid != "" {
				banned[uid] = true
			}
		}

		if readErr == io.EOF {
			return errors.New("unexpected EOF inside active COPY block")
		}
	}
	if activeTable != "" || skipping {
		return errors.New("unterminated COPY block in snapshot")
	}

	now := time.Now().UnixMilli()
	snapAt := now
	if t, tErr := time.Parse(time.RFC3339Nano, snap.CreatedAt); tErr == nil && t.UnixMilli() > 0 {
		snapAt = t.UnixMilli()
	}

	prevSegs, err := journal.ActiveObjects("segment")
	if err != nil {
		return err
	}
	prevPorts, err := journal.ActiveObjects("port")
	if err != nil {
		return err
	}
	prevNames, err := journal.ActiveObjects("name")
	if err != nil {
		return err
	}

	activeUsers := map[string]bool{}
	seenSegs := map[string]bool{}
	seenPorts := map[string]bool{}

	batch, err := journal.BeginBatch()
	if err != nil {
		return err
	}
	defer func() {
		if batch != nil {
			batch.Rollback()
		}
	}()

	if err := batch.ReplaceShadowBanned(banned); err != nil {
		return err
	}
	if err := batch.ResetSegmentStats(); err != nil {
		return err
	}

	slices.SortFunc(segs, func(a, b snapSegment) int {
		if a.submittedAt != b.submittedAt {
			return int(a.submittedAt - b.submittedAt)
		}
		return strings.Compare(a.uuid, b.uuid)
	})
	slices.SortFunc(ports, func(a, b snapPort) int {
		if a.submittedAt != b.submittedAt {
			return int(a.submittedAt - b.submittedAt)
		}
		return strings.Compare(a.uuid, b.uuid)
	})

	for _, s := range segs {
		if s.userID != "" && s.userID != "PORT" && !banned[s.userID] {
			activeUsers[s.userID] = true
		}
		visible := s.hidden == 0 && s.shadowHidden == 0 && s.votes > -2 && !banned[s.userID] && (s.service == "" || s.service == "YouTube" || strings.EqualFold(s.service, "Bilibili"))
		if !visible {
			continue
		}
		seenSegs[s.uuid] = true
		at := s.submittedAt
		if at <= 0 {
			at = snapAt
		}
		act := s.action
		if act == "" {
			act = "skip"
		}
		if err := batch.ObserveMeasuredSegment(s.userID, at, s.uuid, s.videoID, s.cid, s.start, s.end, s.category, act, s.votes, s.views, s.duration, 0); err != nil {
			return err
		}
	}
	for id, owner := range prevSegs {
		if !seenSegs[id] {
			if _, err := batch.ObserveWithdraw(owner, now, id); err != nil {
				return err
			}
		}
	}

	for _, p := range ports {
		if p.userID != "" && p.userID != "PORT" && !banned[p.userID] {
			activeUsers[p.userID] = true
		}
		visible := p.hidden == 0 && p.votes > -2 && !banned[p.userID]
		if !visible {
			continue
		}
		seenPorts[p.uuid] = true
		at := p.submittedAt
		if at <= 0 {
			at = snapAt
		}
		if _, err := batch.ObservePort(p.userID, at, p.uuid, p.bvID, p.ytbID, p.cid, p.votes); err != nil {
			return err
		}
	}
	for id, owner := range prevPorts {
		if !seenPorts[id] {
			if _, err := batch.ObserveUnport(owner, now, id); err != nil {
				return err
			}
		}
	}

	seenNames := map[string]bool{}
	for uid, uname := range names {
		if banned[uid] {
			continue
		}
		if sinceMs > 0 && !activeUsers[uid] && prevNames[uid] == "" {
			continue
		}
		seenNames[uid] = true
		if _, err := batch.ObserveName(uid, snapAt, uname); err != nil {
			return err
		}
	}
	for uid := range prevNames {
		if !seenNames[uid] {
			if _, err := batch.ObserveName(uid, now, ""); err != nil {
				return err
			}
		}
	}

	incRaw, _ := json.Marshal(snap.Included)
	nowISO := time.Now().UTC().Format(time.RFC3339)
	for k, v := range map[string]string{
		"mirror_epoch":         snap.Epoch,
		"mirror_cursor":        snap.Cursor,
		"mirror_included_txs":  string(incRaw),
		"mirror_last_sync":     nowISO,
		"mirror_stats_version": "1",
	} {
		if err := batch.SetSetting(k, v); err != nil {
			return err
		}
	}

	err = batch.Commit()
	batch = nil
	return err
}

type viewDelta struct {
	ID    string `json:"id"`
	UUID  string `json:"uuid"`
	Delta string `json:"delta"`
}

type rowChange struct {
	Table   string           `json:"table"`
	Action  string           `json:"action"`
	Op      string           `json:"op,omitempty"`
	Old     *json.RawMessage `json:"old,omitempty"`
	Row     *json.RawMessage `json:"row,omitempty"`
	Through string           `json:"through,omitempty"`
	Views   []viewDelta      `json:"views,omitempty"`
}

func decodeJSONMap(raw json.RawMessage) (map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) > 0 && trimmed[0] == '"' {
		var inner string
		if err := json.Unmarshal(trimmed, &inner); err != nil {
			return nil, err
		}
		trimmed = []byte(inner)
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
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

// ApplyTransaction streams one incremental Mirror v3 transaction directly into the
// transient BridgeJournal spool without keeping any business replica tables on disk.
func ApplyTransaction(ctx context.Context, journal *federation.BridgeJournal, sinceMs int64, epoch, seqStr, txID, payload, digest string) (int, error) {
	if sha256Hex([]byte(payload)) != digest {
		return 0, errors.New("incremental change digest mismatch")
	}
	var changes []rowChange
	dec := json.NewDecoder(bytes.NewReader([]byte(payload)))
	if err := dec.Decode(&changes); err != nil {
		return 0, err
	}
	for i := range changes {
		if changes[i].Action == "" {
			changes[i].Action = changes[i].Op
		}
	}

	seq, err := parseSeq(seqStr)
	if err != nil || seq <= 0 {
		return 0, fmt.Errorf("invalid replication sequence: %q", seqStr)
	}

	st := ReadReplicaState(journal)
	if st.Epoch != epoch {
		return 0, errors.New("epoch mismatch during apply")
	}
	curSeq, _ := parseSeq(st.Cursor)
	if seq <= curSeq {
		return 0, nil
	}
	if seq != curSeq+1 {
		return 0, fmt.Errorf("replication sequence gap: got %d, want %d", seq, curSeq+1)
	}

	banned, err := journal.ShadowBanned()
	if err != nil {
		return 0, err
	}

	batch, err := journal.BeginBatch()
	if err != nil {
		return 0, err
	}
	defer func() {
		if batch != nil {
			batch.Rollback()
		}
	}()

	if slices.Contains(st.IncludedTxs, txID) {
		included := slices.DeleteFunc(st.IncludedTxs, func(v string) bool { return v == txID })
		incRaw, _ := json.Marshal(included)
		if err := batch.SetSetting("mirror_included_txs", string(incRaw)); err != nil {
			return 0, err
		}
		if err := batch.SetSetting("mirror_cursor", seqStr); err != nil {
			return 0, err
		}
		err = batch.Commit()
		batch = nil
		return 0, err
	}

	now := time.Now().UnixMilli()
	seenDeltas := map[int64]viewDelta{}
	for _, ch := range changes {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		if ch.Action == "VIEWS" {
			if ch.Table != "public.sponsorTimes" || len(ch.Views) == 0 {
				return 0, errors.New("invalid views change")
			}
			for _, v := range ch.Views {
				id, e1 := parseSeq(v.ID)
				delta, e2 := parseSeq(v.Delta)
				if e1 != nil || e2 != nil || id <= 0 || delta == 0 || v.UUID == "" {
					return 0, errors.New("invalid views delta")
				}
				if prev, ok := seenDeltas[id]; ok {
					if prev != v {
						return 0, errors.New("conflicting views delta")
					}
					continue
				}
				seenDeltas[id] = v
				if err := batch.ApplyViewDelta(v.UUID, id, delta); err != nil {
					return 0, err
				}
			}
			continue
		}
		if ch.Old == nil || (ch.Action != "UPDATE" && ch.Action != "INSERT" && ch.Action != "DELETE") {
			return 0, fmt.Errorf("unexpected change action %q on %s", ch.Action, ch.Table)
		}
		oldKey, err := decodeJSONMap(*ch.Old)
		if err != nil {
			return 0, err
		}
		var rowData map[string]any
		if ch.Row != nil {
			rowData, err = decodeJSONMap(*ch.Row)
			if err != nil {
				return 0, err
			}
		}

		switch ch.Table {
		case "public.sponsorTimes":
			oldID := strField(oldKey, "UUID")
			oldOwner := batch.LookupOwner("segment", oldID)
			if oldOwner == "" {
				oldOwner = strField(oldKey, "userID")
			}
			if rowData == nil {
				if oldOwner != "" && oldID != "" {
					if _, err := batch.ObserveWithdraw(oldOwner, now, oldID); err != nil {
						return 0, err
					}
				}
				continue
			}
			newID := strField(rowData, "UUID")
			if oldID != "" && newID != oldID && oldOwner != "" {
				if _, err := batch.ObserveWithdraw(oldOwner, now, oldID); err != nil {
					return 0, err
				}
			}
			existingOwner := batch.LookupOwner("segment", newID)
			submitted := intField(rowData, "timeSubmitted")
			if sinceMs > 0 && submitted < sinceMs && existingOwner == "" {
				continue
			}
			uid := strField(rowData, "userID")
			svc := strField(rowData, "service")
			visible := intField(rowData, "hidden") == 0 && intField(rowData, "shadowHidden") == 0 && intField(rowData, "votes") > -2 && !banned[uid] && (svc == "" || svc == "YouTube" || strings.EqualFold(svc, "Bilibili"))
			if visible {
				act := strField(rowData, "actionType")
				if act == "" {
					act = "skip"
				}
				at := submitted
				if at <= 0 {
					at = now
				}
				through, err := parseSeq(ch.Through)
				if err != nil || through < 0 {
					return 0, errors.New("invalid views fence")
				}
				var views *int64
				if rowData["views"] != nil {
					views, err = parseViews(strField(rowData, "views"))
					if err != nil {
						return 0, err
					}
				}
				if err := batch.ObserveMeasuredSegment(uid, at, newID, strField(rowData, "videoID"), strField(rowData, "cid"), floatField(rowData, "startTime"), floatField(rowData, "endTime"), strField(rowData, "category"), act, intField(rowData, "votes"), views, floatField(rowData, "videoDuration"), through); err != nil {
					return 0, err
				}
			} else if existingOwner != "" {
				if _, err := batch.ObserveWithdraw(existingOwner, now, newID); err != nil {
					return 0, err
				}
			}

		case "public.portVideo":
			oldID := strField(oldKey, "UUID")
			oldOwner := batch.LookupOwner("port", oldID)
			if oldOwner == "" {
				oldOwner = strField(oldKey, "userID")
			}
			if rowData == nil {
				if oldOwner != "" && oldID != "" {
					if _, err := batch.ObserveUnport(oldOwner, now, oldID); err != nil {
						return 0, err
					}
				}
				continue
			}
			newID := strField(rowData, "UUID")
			if oldID != "" && newID != oldID && oldOwner != "" {
				if _, err := batch.ObserveUnport(oldOwner, now, oldID); err != nil {
					return 0, err
				}
			}
			existingOwner := batch.LookupOwner("port", newID)
			submitted := intField(rowData, "timeSubmitted")
			if sinceMs > 0 && submitted < sinceMs && existingOwner == "" {
				continue
			}
			uid := strField(rowData, "userID")
			visible := intField(rowData, "hidden") == 0 && intField(rowData, "votes") > -2 && !banned[uid]
			if visible {
				at := submitted
				if at <= 0 {
					at = now
				}
				if _, err := batch.ObservePort(uid, at, newID, strField(rowData, "bvID"), strField(rowData, "ytbID"), strField(rowData, "cid"), intField(rowData, "votes")); err != nil {
					return 0, err
				}
			} else if existingOwner != "" {
				if _, err := batch.ObserveUnport(existingOwner, now, newID); err != nil {
					return 0, err
				}
			}

		case "public.userNames":
			oldUID := strField(oldKey, "userID")
			if rowData == nil {
				if oldUID != "" && batch.LookupOwner("name", oldUID) != "" {
					if _, err := batch.ObserveName(oldUID, now, ""); err != nil {
						return 0, err
					}
				}
				continue
			}
			newUID := strField(rowData, "userID")
			if oldUID != "" && newUID != oldUID && batch.LookupOwner("name", oldUID) != "" {
				if _, err := batch.ObserveName(oldUID, now, ""); err != nil {
					return 0, err
				}
			}
			uname := strField(rowData, "userName")
			if uname == "" || banned[newUID] {
				if batch.LookupOwner("name", newUID) != "" {
					if _, err := batch.ObserveName(newUID, now, ""); err != nil {
						return 0, err
					}
				}
			} else if newUID != "" {
				if _, err := batch.ObserveName(newUID, now, uname); err != nil {
					return 0, err
				}
			}

		case "public.shadowBannedUsers":
			oldUID := strField(oldKey, "userID")
			if rowData == nil {
				delete(banned, oldUID)
				if err := batch.SetShadowBanned(oldUID, false, now); err != nil {
					return 0, err
				}
			} else {
				newUID := strField(rowData, "userID")
				if oldUID != "" && oldUID != newUID {
					delete(banned, oldUID)
					if err := batch.SetShadowBanned(oldUID, false, now); err != nil {
						return 0, err
					}
				}
				if newUID != "" {
					banned[newUID] = true
					if err := batch.SetShadowBanned(newUID, true, now); err != nil {
						return 0, err
					}
				}
			}
		}
	}

	if err := batch.SetSetting("mirror_cursor", seqStr); err != nil {
		return 0, err
	}
	appended := batch.Appended()
	err = batch.Commit()
	batch = nil
	return appended, err
}
