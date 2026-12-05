"""Restore an official CSV zip into a freshly initialized PostgreSQL database."""
import csv
import os
import re
import subprocess
import sys
import zipfile

TABLES = ('sponsorTimes', 'categoryVotes', 'lockCategories', 'vipUsers', 'warnings')


def restore(path):
    command = ['docker', 'exec', '-i', os.environ['PG_CONTAINER'], 'psql', '-X',
               '-v', 'ON_ERROR_STOP=1', '-U', os.environ['PGUSER'], '-d', os.environ['PGDATABASE']]
    with zipfile.ZipFile(path) as archive, subprocess.Popen(command, stdin=subprocess.PIPE) as process:
        stream = process.stdin
        def sql(statement):
            stream.write((statement + '\n').encode())

        sql('BEGIN; SET LOCAL search_path TO public;')
        for name in TABLES:
            table = '"' + name + '"'
            sql(f'LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE;')
            sql(f"DO $$ BEGIN IF EXISTS (SELECT FROM {table}) THEN RAISE EXCEPTION 'Target {name} must be empty'; END IF; END $$;")
            with archive.open(name + '.csv') as data:
                columns = next(csv.reader([data.readline().decode('utf-8-sig')]))
                if not all(re.fullmatch(r'[A-Za-z][A-Za-z0-9]*', col) for col in columns):
                    raise ValueError('Unexpected column name')
                fields = ','.join('"' + col + '"' for col in columns)
                sql(f'COPY {table} ({fields}) FROM STDIN WITH (FORMAT csv);')
                for line in data:
                    if line.rstrip(b'\r\n') == b'\\.':
                        raise ValueError('Ambiguous psql end marker in CSV')
                    stream.write(line)
                sql('\\.')
            if 'id' in columns:
                sql(f"SELECT setval(pg_get_serial_sequence('{table}', 'id'), COALESCE(max(id),1), count(*)>0) FROM {table};")
            sql(f'ANALYZE {table};')
        sql("INSERT INTO config(key,value) VALUES ('updated', CURRENT_TIMESTAMP::text) ON CONFLICT(key) DO UPDATE SET value=excluded.value;")
        sql('COMMIT;')
        stream.close()
        if process.wait():
            raise SystemExit('Restore failed')


if __name__ == '__main__':
    restore(sys.argv[1])
