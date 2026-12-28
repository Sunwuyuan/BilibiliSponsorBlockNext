"""Process smoke test for the Go API with disposable PostgreSQL and Redis."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time


GOAPI = Path(__file__).resolve().parents[2]
SCHEMAS = GOAPI / 'databases'
RUNTIME = 'golang:1.25'


def docker(*args):
    return subprocess.check_output(['docker', *map(str, args)], text=True).strip()


def remove(*args):
    subprocess.run(['docker', *args], check=True, stdout=subprocess.DEVNULL)


def start(stack, network, alias, *args):
    container = docker('create', '--pull=never', '--network', network,
                       '--network-alias', alias, *args)
    stack.callback(remove, 'rm', '-fv', container)
    docker('start', container)
    return container


def wait_for(label, probe, container):
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if docker('inspect', '-f', '{{.State.Running}}', container) != 'true':
            break
        try:
            if probe():
                return
        except (OSError, subprocess.CalledProcessError):
            pass
        time.sleep(0.25)
    raise RuntimeError(f'{label} failed to start\n{docker("logs", container)}')


def request(api, method, path, expected):
    command, port = api
    result = subprocess.check_output([*command, 'curl', '--noproxy', '*', '-sS', '--max-time', '5', '-X', method,
                                      '-w', '|%{http_code}|%{content_type}', f'http://127.0.0.1:{port}' + path], text=True)
    body, code, media = result.rsplit('|', 2)
    if code != str(expected):
        raise RuntimeError(f'{method} {path} returned {code}, expected {expected}: {body}')
    return json.loads(body) if 'application/json' in media else body


def equal(actual, expected, label):
    if actual != expected:
        raise RuntimeError(f'{label}: expected {expected!r}, received {actual!r}')


def stop_process(process):
    process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def start_native(stack, binary, directory, port):
    log = directory / 'service.log'
    with log.open('w') as output:
        process = subprocess.Popen([binary, '-listen-host', '127.0.0.1'], cwd=directory, env={'PATH': os.defpath, 'HOME': str(directory)},
                                   stdout=output, stderr=subprocess.STDOUT)
    stack.callback(stop_process, process)
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and process.poll() is None:
        ready = subprocess.run(['curl', '--noproxy', '*', '-sf', '--max-time', '1',
                                f'http://127.0.0.1:{port}/api/ready'], capture_output=True)
        if ready.returncode == 0:
            return [], port
        time.sleep(0.1)
    raise RuntimeError(f'Service failed to start\n{log.read_text()}')


def published_port(container, port):
    return int(docker('port', container, f'{port}/tcp').rsplit(':', 1)[1])


def run(binary, work, native):
    with ExitStack() as stack:
        network = docker('network', 'create', *([] if native else ['--internal']), 'goapi-smoke-' + secrets.token_hex(6))
        stack.callback(remove, 'network', 'rm', network)
        password = secrets.token_hex(24)
        pg = start(stack, network, 'pg', *(['-p', '127.0.0.1::5432'] if native else []), '--tmpfs', '/var/lib/postgresql/data',
                   '-e', 'POSTGRES_USER=smoke', '-e', 'POSTGRES_DB=smoke',
                   '-e', 'POSTGRES_PASSWORD=' + password, 'postgres:14-alpine')
        redis = start(stack, network, 'redis', *(['-p', '127.0.0.1::6379'] if native else []), '--tmpfs', '/data', 'redis:7-alpine',
                      'redis-server', '--save', '', '--appendonly', 'no')
        wait_for('PostgreSQL', lambda: docker('exec', pg, 'pg_isready', '-h', '127.0.0.1',
                                              '-U', 'smoke', '-d', 'smoke').endswith('accepting connections'), pg)
        wait_for('Redis', lambda: docker('exec', redis, 'redis-cli', 'ping') == 'PONG', redis)

        if native:
            dsn = f'postgres://smoke:{password}@127.0.0.1:{published_port(pg, 5432)}/smoke?sslmode=disable'
            subprocess.run(['go', 'test', '-count=1', '-run', '^TestPostgresCapture$', './internal/federation'],
                           cwd=GOAPI, env=dict(os.environ, FEDERATION_TEST_POSTGRES=dsn), check=True)

        salt = secrets.token_hex(24)
        user = 'userID=' + secrets.token_hex(24)
        write = '/api/setUsername?' + user + '&username='
        read = '/api/getUsername?' + user
        for role, mode in [('primary', 'production'), ('mirror', 'mirror')]:
            directory = work / role
            directory.mkdir()
            # Only expose migrations to the test containers, never local SQLite data.
            schemas = directory / 'databases'
            schemas.mkdir()
            for script in SCHEMAS.glob('*.sql'):
                shutil.copyfile(script, schemas / script.name)
            config = {'mode': mode, 'port': 8080, 'globalSalt': salt,
                      'postgres': {'enabled': True, 'host': 'pg', 'user': 'smoke',
                                   'password': password, 'db': 'smoke'},
                      'redis': {'enabled': True, 'socket': {'host': 'redis', 'port': 6379}},
                      'crons': {'enabled': False}}
            if native:
                with socket.socket() as sock:
                    sock.bind(('127.0.0.1', 0))
                    config['port'] = sock.getsockname()[1]
                config['postgres'].update(host='127.0.0.1', port=published_port(pg, 5432))
                config['redis']['socket'].update(host='127.0.0.1', port=published_port(redis, 6379))
            (directory / 'config.json').write_text(json.dumps(config))
            if native:
                api = start_native(stack, binary, directory, config['port'])
            else:
                container = start(stack, network, role, '-w', '/app',
                                  '-v', f'{directory}/config.json:/app/config.json:ro', '-v', f'{schemas}:/app/databases:ro',
                                  '-v', f'{binary}:/service:ro', RUNTIME, '/service')
                wait_for(role, lambda: docker('exec', container, 'curl', '-sf', '--max-time', '3',
                                              '-o', '/dev/null', '-w', '%{http_code}',
                                              'http://127.0.0.1:8080/api/ready') == '200', container)
                api = ['docker', 'exec', container], 8080
            request(api, 'GET', '/api/ready', 200)
            caps = request(api, 'GET', '/api/capabilities', 200)
            equal(caps['role'], role, 'capabilities role')
            equal(caps['readOnly'], role == 'mirror', 'capabilities readOnly')
            if role == 'primary':
                request(api, 'POST', write + 'SmokeTester', 200)
                request(api, 'POST', write + 'RateLimited', 429)
                locks = docker('exec', redis, 'redis-cli', '--scan', '--pattern', 'lock.setUsername:*').splitlines()
                equal(len(locks), 1, 'Redis username locks')
            else:
                denied = request(api, 'POST', write + 'MirrorWrite', 405)
                equal(denied['error'], 'read_only_mirror', 'mirror rejection')
            equal(request(api, 'GET', read, 200), {'userName': 'SmokeTester'}, role + ' username read')
            count = docker('exec', pg, 'psql', '-U', 'smoke', '-d', 'smoke', '-Atc',
                           'SELECT count(*) FROM private."userNameLogs"')
            equal(count, '1', role + ' committed username audit rows')
            print(f'{role} passed', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument('--linux-bin', type=Path, help='existing executable for the local Docker Linux platform')
    group.add_argument('--native-bin', type=Path, help='existing executable for the host operating system')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='goapi-pg-') as tmp:
        work = Path(tmp).resolve()
        if args.linux_bin or args.native_bin:
            binary = (args.linux_bin or args.native_bin).resolve(strict=True)
        else:
            binary = work / 'goapi'
            source = work / 'src'
            shutil.copytree(GOAPI / 'internal', source / 'internal')
            for file in [GOAPI / 'go.mod', GOAPI / 'go.sum', *GOAPI.glob('*.go')]:
                shutil.copyfile(file, source / file.name)
            docker('run', '--rm', '--pull=never', '-v', f'{source}:/src:ro', '-w', '/src',
                   '-v', f'{work}:/out', RUNTIME, 'go', 'build', '-mod=readonly', '-o', '/out/goapi', '.')
        run(binary, work, native=bool(args.native_bin))


if __name__ == '__main__':
    main()
