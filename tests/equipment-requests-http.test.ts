import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

test("modo integrado exige permissão explícita e restringe decisões legadas a administradores", async () => {
  Object.assign(process.env, {
    NODE_ENV:"test", SKIP_VITE:"true", ALLOW_MEMORY_FALLBACK:"true",
    JWT_SECRET:"isolated-integration-test-secret-32-chars",
    DATABASE_URL:"", PORT:"0", INITIAL_ADMIN_USER:"requests_admin",
    INITIAL_ADMIN_PASSWORD:"RequestsAdmin@2026", REQUESTS_INTEGRATION_ENABLED:"true",
  });
  const { startServer } = await import("../server");
  const server = await startServer();
  const base = "http://127.0.0.1:"+(server.address() as AddressInfo).port;
  async function call(path:string, method="GET", token="", body?:unknown) {
    return fetch(base+path,{method,headers:{ "Content-Type":"application/json", ...(token?{Authorization:"Bearer "+token}:{}) },body:body===undefined?undefined:JSON.stringify(body)});
  }
  async function login(username:string,password:string) {
    const result=await call("/api/auth/login","POST","",{username,password});
    assert.equal(result.status,200);
    return (await result.json()).token as string;
  }
  try {
    const admin=await login("requests_admin","RequestsAdmin@2026");
    const readOnly=await call("/api/users","POST",admin,{username:"request_reader",fullName:"Leitor Teste",email:"reader@example.com",password:"ReaderTest@2026",role:"operador",active:true,permissions:["solicitacoes"]});
    assert.equal(readOnly.status,201);
    const granted=await call("/api/users","POST",admin,{username:"request_creator",fullName:"Criador Teste",email:"creator@example.com",password:"CreatorTest@2026",role:"operador",active:true,permissions:["solicitacoes_criar"]});
    assert.equal(granted.status,201);
    const reader=await login("request_reader","ReaderTest@2026");
    const creator=await login("request_creator","CreatorTest@2026");
    assert.equal((await call("/api/requests","GET")).status,401);
    assert.equal((await call("/api/requests","GET",reader)).status,200);
    assert.equal((await call("/api/requests","POST",reader,{type:"Devolução",data:{}})).status,403);
    assert.equal((await call("/api/requests","POST",admin,{type:"Devolução",data:{}})).status,403);
    assert.equal((await call("/api/requests","GET",creator)).status,403);
    assert.equal((await call("/api/requests/sync","POST",creator,{})).status,403);
    assert.equal((await call("/api/requests","POST",creator,{type:"Devolução",data:{}})).status,503); // PostgreSQL obrigatório
    assert.equal((await call("/api/requests/request-test/approve","POST",admin,{})).status,404);
    assert.equal((await call("/api/requests/request-test/reject","POST",admin,{})).status,404);
    assert.equal((await call("/api/requests/request-test/reject","POST",creator,{})).status,403);
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});
