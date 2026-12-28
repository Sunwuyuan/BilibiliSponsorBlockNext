package metrics

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"io"
	"sync/atomic"
	"time"

	"github.com/lib/pq"
)

// Each public, private or replica pool has its own driver and rolling samples.
type pgDriver struct {
	driver.Driver
	reads, writes, failures window
	replica                 atomic.Pointer[sql.DB]
}
type pgConnector struct {
	*pq.Connector
	stats *pgDriver
}

func (c pgConnector) Driver() driver.Driver { return c.stats }
func (c pgConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return &pgConn{conn.(pqConn), c.stats}, nil
}
func OpenPostgres(dsn string) (*sql.DB, error) {
	connector, err := pq.NewConnector(dsn)
	if err != nil {
		return nil, err
	}
	return sql.OpenDB(pgConnector{connector, &pgDriver{Driver: connector.Driver()}}), nil
}

// IncludeReplica associates the optional read pool with its primary for readiness.
// Pool lifetime and closing remain the responsibility of the storage package.
func IncludeReplica(primary, replica *sql.DB) {
	if primary != nil {
		if d, ok := primary.Driver().(*pgDriver); ok {
			d.replica.Store(replica)
		}
	}
}

func Replica(primary *sql.DB) *sql.DB {
	if primary != nil {
		if d, ok := primary.Driver().(*pgDriver); ok {
			return d.replica.Load()
		}
	}
	return nil
}

type PostgresStats struct{ ReadMS, WriteMS, FailedMS float64 }

func PostgresSnapshot(db *sql.DB) PostgresStats {
	if db != nil {
		if d, ok := db.Driver().(*pgDriver); ok {
			return PostgresStats{d.reads.average(), d.writes.average(), d.failures.average()}
		}
	}
	return PostgresStats{}
}

type pqConn interface {
	driver.Conn
	driver.QueryerContext
	driver.ExecerContext
	driver.ConnPrepareContext
	driver.ConnBeginTx
	driver.Validator
	driver.SessionResetter
	driver.Pinger
}
type pgConn struct {
	pqConn
	stats *pgDriver
}

func (c *pgConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	start := time.Now()
	res, err := c.pqConn.ExecContext(ctx, q, args)
	c.stats.finishWrite(start, err)
	return res, err
}
func (c *pgConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	start := time.Now()
	rows, err := c.pqConn.QueryContext(ctx, q, args)
	return c.stats.measureRows(start, rows, err)
}
func (c *pgConn) Prepare(q string) (driver.Stmt, error) {
	return c.PrepareContext(context.Background(), q)
}
func (c *pgConn) PrepareContext(ctx context.Context, q string) (driver.Stmt, error) {
	stmt, err := c.pqConn.PrepareContext(ctx, q)
	if err != nil {
		return nil, err
	}
	if s, ok := stmt.(pqStmt); ok {
		return &pgStmt{s, c.stats}, nil
	}
	return stmt, nil /* pq COPY has a different driver interface */
}

type pqStmt interface {
	driver.Stmt
	driver.StmtExecContext
	driver.StmtQueryContext
}
type pgStmt struct {
	pqStmt
	stats *pgDriver
}

func (s *pgStmt) ExecContext(ctx context.Context, args []driver.NamedValue) (driver.Result, error) {
	start := time.Now()
	res, err := s.pqStmt.ExecContext(ctx, args)
	s.stats.finishWrite(start, err)
	return res, err
}
func (s *pgStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	start := time.Now()
	rows, err := s.pqStmt.QueryContext(ctx, args)
	return s.stats.measureRows(start, rows, err)
}
func (d *pgDriver) finishWrite(start time.Time, err error) {
	if err != nil {
		d.failures.add(start)
	} else {
		d.writes.add(start)
	}
}

// Forward lib/pq row metadata and multiple result sets. Include row consumption
// in read latency, since pq can receive additional server data during Next or Close.
type pqRows interface {
	driver.RowsNextResultSet
	driver.RowsColumnTypeScanType
	driver.RowsColumnTypeDatabaseTypeName
	driver.RowsColumnTypeLength
	driver.RowsColumnTypePrecisionScale
}
type pgRows struct {
	pqRows
	stats  *pgDriver
	start  time.Time
	failed bool
}

func (d *pgDriver) measureRows(start time.Time, rows driver.Rows, err error) (driver.Rows, error) {
	if err != nil {
		d.failures.add(start)
		return nil, err
	}
	return &pgRows{pqRows: rows.(pqRows), stats: d, start: start}, nil
}
func (r *pgRows) Next(dest []driver.Value) error {
	err := r.pqRows.Next(dest)
	if err != nil && err != io.EOF {
		r.failed = true
	}
	return err
}
func (r *pgRows) NextResultSet() error {
	err := r.pqRows.NextResultSet()
	if err != nil && err != io.EOF {
		r.failed = true
	}
	return err
}
func (r *pgRows) Close() error {
	err := r.pqRows.Close()
	if err != nil || r.failed {
		r.stats.failures.add(r.start)
	} else {
		r.stats.reads.add(r.start)
	}
	return err
}
