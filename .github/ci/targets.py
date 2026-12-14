"""Resolve the two deploy credentials locally on the ephemeral Actions runner."""
import base64
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile

# Only hashes of public deployment keys are stored in this repository.
known = {
    "sizTy78LyYs9kuR+M2LRQrcEReZU0TzZY2RrSrkZb48":1,
    "rQSA6gVT6jZ96c55yKpIfsVPj9QjuKvQHy4++U+aLsQ":2,
}
def parse(raw):
    if isinstance(raw,dict):
        return [raw]
    raw=raw.strip()
    if raw.startswith("-----BEGIN "):
        return [{"key":raw}]
    if not raw.startswith(("{","[")):
        raw=base64.b64decode("".join(raw.split()),validate=True).decode()
    try:
        obj=json.loads(raw)
        if isinstance(obj,list):
            return obj
        return [obj]
    except ValueError:
        raise ValueError("Invalid deployment format") from None

def resolve():
    os.umask(0o077)
    out=pathlib.Path.home()/".ssh"
    out.mkdir(mode=0o700,exist_ok=True)
    selected={}
    for source in ["NODE1_DEPLOY","NODE2_DEPLOY","SUCHAN"]:
        raw=os.getenv(source,"")
        if not raw or len(selected)==2:
            continue
        try:
            entries=parse(raw)
        except Exception:
            print(source,"is not a supported deployment config")
            continue
        for entry in entries:
            try:
                cfg=parse(entry)[0]
                pem=cfg["key"].strip().replace("\r","")+"\n"
                with tempfile.NamedTemporaryFile() as f:
                    f.write(pem.encode())
                    f.flush()
                    pub=subprocess.run(["ssh-keygen","-y","-P","","-f",f.name],
                                       stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=True,timeout=5).stdout
                fp=base64.b64encode(hashlib.sha256(base64.b64decode(pub.split()[1])).digest()).decode().rstrip("=")
                i=known[fp] if source=="SUCHAN" else int(source[4])
                if i in selected:
                    continue
                if source=="SUCHAN":
                    print("SUCHAN matches the N%d deployment key" % i)
                host,user,pin=(cfg[k] for k in ["host","user","hostKey"])
                if not (re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9.-]*",host) and
                        re.fullmatch("[a-zA-Z_][a-zA-Z0-9_-]*",user) and
                        re.fullmatch("ssh-ed25519 [A-Za-z0-9+/]{68}",pin)):
                    raise ValueError()
            except Exception:
                print(source,"does not provide a complete recognized node entry")
                continue
            print("::add-mask::"+host)
            print("::add-mask::"+user)
            selected[i]=(host,user,pin,pem)
            print(source,"configured for N%d"%i)
    missing=set([1,2])-set(selected)
    if missing:
        sys.exit("Missing "+", ".join("NODE%d_DEPLOY"%i for i in sorted(missing)))
    if selected[1][0]==selected[2][0]:
        sys.exit("Expected two distinct targets")
    with (out/"config").open("a") as config:
        for i,(host,user,pin,pem) in selected.items():
            (out/("game%d"%i)).write_text(pem)
            (out/("game%d.hosts"%i)).write_text(host+" "+pin+"\n")
            config.write(f"""
Host hall{i}
    HostName {host}
    User {user}
    IdentityFile ~/.ssh/game{i}
    UserKnownHostsFile ~/.ssh/game{i}.hosts
    StrictHostKeyChecking yes
    IdentitiesOnly yes
    BatchMode yes
    ForwardAgent no
    ConnectTimeout 15
    ServerAliveInterval 15
    ServerAliveCountMax 3
""")

if __name__=="__main__":
    resolve()
