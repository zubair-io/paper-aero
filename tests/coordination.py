"""Run against a built paperaerod with the local paperaero:local container image."""
import http.server
import json
import os
import pathlib
import subprocess
import tempfile
import threading
import time

class Endpoint(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        prompt=body['messages'][-1]['content']
        if 'Independent project check failed' in prompt:
            answer=json.dumps({'edits':[{'old':'wrong','new':'correct'}]})
        elif 'response_format' in body:
            answer=json.dumps({'stages':[{'title':'Build a working answer file','file':'output.txt'}]})
        else:
            answer='wrong'
        data=json.dumps({'choices':[{'message':{'content':answer},'finish_reason':'stop'}],
                         'usage':{'prompt_tokens':10,'completion_tokens':3}}).encode()
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.end_headers()
        self.wfile.write(data)

def request(op,**values):
    print(json.dumps(dict(id='test',body=dict(op=op,**values))),file=proc.stdin,flush=True)
    for line in proc.stdout:
        response=json.loads(line)
        if response.get('id')=='test':
            assert 'error' not in response, response
            return response['data']
    raise RuntimeError('daemon exited')

with tempfile.TemporaryDirectory() as tmp, http.server.HTTPServer(('127.0.0.1',0),Endpoint) as server:
    threading.Thread(target=server.serve_forever,daemon=True).start()
    project=pathlib.Path(tmp)/'project'
    project.mkdir()
    (project/'Verify.sh').write_text('set -eu\ngrep -qx correct output.txt\n')
    with subprocess.Popen(['target/debug/paperaerod','--stdio'],text=True,stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,env=dict(os.environ,PAPER_HOME=tmp+'/profile')) as proc:
        try:
            pid=request('project',path=str(project))
            ep=request('endpoint',url=f'http://127.0.0.1:{server.server_port}/v1',name='Mock',model='test',prices=[0,0,0])
            run=request('coordinate',id=pid,endpoint=ep,text='Write an answer',recipe='offline',confirm=True)
            for attempt in range(180):
                items=request('workList',id=pid)['items']
                if items[-1]['phase'] in ('review','blocked'):
                    break
                time.sleep(0.5)
            assert len(items)==2 and items[0]['parent']==run['number'],items
            assert all(i['phase']=='review' for i in items),items
            output=pathlib.Path(tmp)/'profile'/'coordination'/run['session']
            assert (output/'check-0.txt').exists() and (output/'check-1.txt').exists()
            assert not (project/'output.txt').exists()
            assert (output/'source'/'output.txt').read_text().strip()=='correct'
            print('Plan, tickets, failed check, repair and recheck passed')
        finally:
            proc.stdin.close()
