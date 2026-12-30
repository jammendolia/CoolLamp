"""Run inside the CoolLamp VM against Nginx. No registration or email is created."""
import http.client
def probe(path,status,method="GET",body=None,origin="capacitor://localhost",ip="192.0.2.50",proto="https",extra={}):
    headers={"Host":"api.coollamp.us","CF-Connecting-IP":ip,"X-Forwarded-Proto":proto,"Content-Type":"application/json","Origin":origin,**extra}
    c=http.client.HTTPConnection("127.0.0.1",4320,timeout=5)
    c.request(method,path,body,headers)
    r=c.getresponse()
    b=r.read()
    assert r.status==status,(method,path,r.status,status)
    assert r.getheader("Cache-Control")=="no-store"
    if origin in ["https://localhost","capacitor://localhost"]: assert r.getheader("Access-Control-Allow-Origin")==origin
    c.close()
    return b
probe("/health",200)
probe("/health",403,proto="http")
probe("/health",403,origin="https://example.org")
probe("/health",403,ip="")
probe("/v1/session",401,origin="https://localhost")
probe("/v1/session",405,method="POST")
probe("/v1/auth/register/start",204,method="OPTIONS",extra={"Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"content-type,authorization"})
probe("/v1/auth/login/password",400,"POST","{}")
probe("/v1/auth/register/start",413,"POST"," "*17000)
for route in ["/v1/auth/phone/challenge","/v1/auth/phone/approve"]:
    probe(route,400,"POST","{}",ip="192.0.2.52")
item="a"*32
for route in [f"/v1/sessions/{item}/revoke",f"/v1/requests/{item}/resolve",
              f"/v1/homes/{item}/invitations/{item}/cancel"]:
    probe(route,401,"POST","{}")
probe("/metrics",404)
probe("/v1/auth/development-sign-in",404,"POST","{}")
probe("/v1/homes/"+("a"*32),401)
for status in [400,400,400,429]:probe("/v1/auth/register/start",status,"POST","{}",ip="192.0.2.51")
print("Private ingress checks passed including preflight, HTTPS, authentication, body limit, route and email throttles.")
