use super::{schema, Service};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header,
    server::conn::http1,
    service::service_fn,
    Request, Response,
};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::{
    convert::Infallible,
    net::{Ipv4Addr, TcpListener},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{sync::oneshot, task::JoinSet, time::timeout};

pub(super) const VERSIONS: &[&str] = &["2026-07-28", "2025-11-25", "2025-06-18"];
const MAX_BODY: usize = 32768;
type Reply = Response<Full<Bytes>>;
struct Endpoint {
    host: String,
    bearer: String,
    service: Service,
}
pub(super) struct Server {
    stop: oneshot::Sender<()>,
    done: oneshot::Receiver<()>,
}
impl Server {
    pub fn running(&self) -> bool {
        !self.stop.is_closed()
    }
    pub async fn close(self) {
        let _ = self.stop.send(());
        let _ = self.done.await;
    }
}

pub(super) fn listen(port: u16, key: &str, service: Service) -> std::io::Result<(u16, Server)> {
    listen_with(port, key, service, |listener, cx| listener.poll_accept(cx))
}
pub(super) fn listen_with(
    port: u16,
    key: &str,
    service: Service,
    mut accept: impl FnMut(
            &tokio::net::TcpListener,
            &mut std::task::Context<'_>,
        )
            -> std::task::Poll<std::io::Result<(tokio::net::TcpStream, std::net::SocketAddr)>>
        + Send
        + 'static,
) -> std::io::Result<(u16, Server)> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let endpoint = Arc::new(Endpoint {
        host: format!("127.0.0.1:{port}"),
        bearer: format!("Bearer {key}"),
        service,
    });
    let (stop, mut stopping) = oneshot::channel();
    let (finished, done) = oneshot::channel();
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = tokio::net::TcpListener::from_std(listener) else {
            return;
        };
        let mut connections = JoinSet::new();
        let mut pending =
            std::collections::VecDeque::<(tokio::task::AbortHandle, Arc<AtomicBool>)>::new();
        loop {
            tokio::select! {
                biased;
                _=&mut stopping=>break,
                Some(_)=connections.join_next(),if !connections.is_empty()=>{},
                accepted=std::future::poll_fn(|cx|accept(&listener,cx)),if connections.len()<8=>{
                    let Ok((socket,_))=accepted else{
                        tokio::select!{_=&mut stopping=>break,_=tokio::time::sleep(Duration::from_millis(100))=>continue}
                    };
                    pending.retain(|(task,authorized)|!task.is_finished()&&!authorized.load(Ordering::Acquire));
                    if pending.len()>=4 {
                        if let Some((oldest,authorized))=pending.pop_front(){
                            if !authorized.swap(true,Ordering::AcqRel){oldest.abort();}
                        }
                    }
                    let endpoint=endpoint.clone();
                    let authorized=Arc::new(AtomicBool::new(false));
                    let flag=authorized.clone();
                    let task=connections.spawn(async move{
                        let serve=service_fn(move|request| {
                            let endpoint=endpoint.clone();
                            let flag=flag.clone();
                            async move{Ok::<_,Infallible>(endpoint.handle(request,&flag).await)}
                        });
                        let mut http=http1::Builder::new();
                        http.keep_alive(false).max_headers(48).max_buf_size(32768)
                            .timer(hyper_util::rt::TokioTimer::new()).header_read_timeout(Duration::from_secs(5));
                        let _=timeout(Duration::from_secs(125),http.serve_connection(TokioIo::new(socket),serve)).await;
                    });
                    pending.push_back((task,authorized));
                }
            }
        }
        drop(listener);
        connections.shutdown().await;
        let _ = finished.send(());
    });
    Ok((port, Server { stop, done }))
}
fn reply(status: u16, body: Option<Value>) -> Reply {
    let mut r = Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "no-store");
    if status == 405 {
        r = r.header(header::ALLOW, "POST");
    }
    if status == 401 {
        r = r.header(header::WWW_AUTHENTICATE, "Bearer");
    }
    if body.is_some() {
        r = r.header(header::CONTENT_TYPE, "application/json");
    }
    r.body(Full::new(Bytes::from(
        body.map(|b| b.to_string()).unwrap_or_default(),
    )))
    .unwrap()
}
fn error(status: u16, id: &Value, code: i64, message: &str) -> Reply {
    let mut body = json!({"jsonrpc":"2.0","error":{"code":code,"message":message}});
    if !id.is_null() {
        body["id"] = id.clone();
    }
    reply(status, Some(body))
}
fn single<'a>(headers: &'a hyper::HeaderMap, key: &str) -> Option<&'a str> {
    let mut values = headers.get_all(key).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}
impl Endpoint {
    async fn handle(&self, request: Request<Incoming>, authorized: &AtomicBool) -> Reply {
        let (parts, body) = request.into_parts();
        let h = &parts.headers;
        if h.contains_key(header::ORIGIN)
            || single(h, "host") != Some(&self.host)
            || parts.uri.authority().is_some()
        {
            return reply(403, None);
        }
        if !bool::from(
            single(h, "authorization")
                .unwrap_or("")
                .as_bytes()
                .ct_eq(self.bearer.as_bytes()),
        ) {
            return reply(401, None);
        }
        if authorized.swap(true, Ordering::AcqRel) {
            return reply(503, None);
        }
        if parts.uri != "/mcp" {
            return reply(404, None);
        }
        if parts.method != hyper::Method::POST {
            return reply(405, None);
        }
        if single(h, "content-length")
            .and_then(|n| n.parse::<u64>().ok())
            .is_some_and(|n| n > MAX_BODY as u64)
        {
            return reply(413, None);
        }
        if !single(h, "content-type").is_some_and(|s| {
            s.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        }) {
            return reply(415, None);
        }
        let data = match timeout(
            Duration::from_secs(5),
            Limited::new(body, MAX_BODY).collect(),
        )
        .await
        {
            Ok(Ok(bytes)) => bytes.to_bytes(),
            Ok(Err(_)) => return reply(413, None),
            Err(_) => return reply(408, None),
        };
        let Ok(msg) = serde_json::from_slice::<Value>(&data) else {
            return error(400, &Value::Null, -32700, "Parse error");
        };
        let id = &msg["id"];
        let method = msg["method"].as_str().unwrap_or("");
        let params = &msg["params"];
        if msg["jsonrpc"] != "2.0"
            || method.is_empty()
            || msg.get("id").is_some() && !(id.is_string() || id.is_i64() || id.is_u64())
            || msg.get("params").is_some() && !params.is_object()
        {
            return error(400, &Value::Null, -32600, "Invalid request");
        }
        let version = single(h, "mcp-protocol-version").unwrap_or("2025-06-18");
        let meta = &params["_meta"];
        let modern = version == VERSIONS[0];
        let name = params["name"].as_str().unwrap_or("");
        if ["mcp-protocol-version", "mcp-method", "mcp-name"]
            .iter()
            .any(|k| h.contains_key(*k) && single(h, k).is_none())
            || (modern
                || meta
                    .get("io.modelcontextprotocol/protocolVersion")
                    .is_some())
                && meta["io.modelcontextprotocol/protocolVersion"] != version
            || (modern || h.contains_key("mcp-method")) && single(h, "mcp-method") != Some(method)
            || (modern && method == "tools/call" || h.contains_key("mcp-name"))
                && single(h, "mcp-name") != Some(name)
        {
            return error(400, id, -32020, "Header mismatch");
        }
        if !VERSIONS.contains(&version) {
            return reply(
                400,
                Some(
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32022,"message":"Unsupported protocol version","data":{"supported":VERSIONS,"requested":version}}}),
                ),
            );
        }
        if id.is_null() {
            return reply(
                if method.starts_with("notifications/") {
                    202
                } else {
                    400
                },
                None,
            );
        }
        let info = json!({"name":"civup","version":env!("CARGO_PKG_VERSION")});
        let mut result = match method {
            "initialize" if !modern => {
                let supported = params["protocolVersion"]
                    .as_str()
                    .filter(|v| VERSIONS[1..].contains(v))
                    .unwrap_or(VERSIONS[1]);
                json!({"protocolVersion":supported,"capabilities":{"tools":{}},"serverInfo":info,"instructions":schema::INSTRUCTIONS})
            }
            "server/discover" if modern => {
                json!({"supportedVersions":VERSIONS,"capabilities":{"tools":{}},"instructions":schema::INSTRUCTIONS})
            }
            "ping" if !modern => json!({}),
            "tools/list" => json!({"tools":&*schema::TOOLS}),
            "tools/call" => {
                let empty = json!({});
                let args = params.get("arguments").unwrap_or(&empty);
                if !args.is_object() || !schema::TOOLS.iter().any(|t| t["name"] == name) {
                    return error(
                        if modern { 400 } else { 200 },
                        id,
                        -32602,
                        "Unknown tool or invalid arguments",
                    );
                }
                let answer = match schema::validate(name, args) {
                    Err(data) if version == "2025-06-18" => {
                        return reply(
                            200,
                            Some(
                                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":"Invalid arguments","data":data}}),
                            ),
                        )
                    }
                    Err(error) => error,
                    Ok(valid) => {
                        match timeout(Duration::from_secs(110), self.service.call(name, &valid))
                            .await
                        {
                            Ok(Ok(v)) => v,
                            Ok(Err("invalid_cursor")) => schema::bad(
                                "cursor",
                                json!("next from matches with the same filters"),
                            ),
                            Ok(Err(code)) => json!({"error":code}),
                            Err(_) => json!({"error":"timeout"}),
                        }
                    }
                };
                tool_result(name, args, answer, id)
            }
            _ => {
                return error(
                    if modern { 404 } else { 200 },
                    id,
                    -32601,
                    "Method not found",
                )
            }
        };
        if modern {
            if matches!(method, "server/discover" | "tools/list") {
                result["ttlMs"] = json!(0);
                result["cacheScope"] = json!("private");
            }
            result["resultType"] = json!("complete");
            result["_meta"] = json!({"io.modelcontextprotocol/serverInfo":info});
        }
        let response = json!({"jsonrpc":"2.0","id":id,"result":result});
        if response.to_string().len() > 200000 {
            return error(200, id, -32603, "Answer too large");
        }
        reply(200, Some(response))
    }
}

fn tool_result(name: &str, args: &Value, mut answer: Value, id: &Value) -> Value {
    let overhead = id.to_string().len() + 512;
    loop {
        let text = answer.to_string();
        let size = json!(&text).to_string().len() + overhead;
        if size <= 200000 {
            let mut out = json!({"content":[{"type":"text","text":text}],"isError":answer.get("error").is_some()});
            if size + text.len() <= 200000 {
                out["structuredContent"] = answer;
            }
            return out;
        }
        let field = match name {
            "events" => "events",
            "turns" => "turns",
            "benchmarks" => "rows",
            "docs" => "pages",
            _ => "",
        };
        let Some(items) = answer
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .filter(|a| a.len() > 1)
        else {
            answer = json!({"error":"answer_too_large"});
            continue;
        };
        let count = items.len() / 2;
        items.truncate(count);
        if name == "turns" {
            for player in answer["players"].as_array_mut().into_iter().flatten() {
                if let Some(columns) = player["columns"].as_object_mut() {
                    for values in columns.values_mut().filter_map(Value::as_array_mut) {
                        values.truncate(count);
                    }
                }
            }
        }
        answer["next"] = json!(args["cursor"].as_u64().unwrap_or(0) + count as u64);
    }
}

#[cfg(test)]
#[test]
fn escaped_page_resumes_after_the_rows_that_fit() {
    let event = json!({"item":"\"".repeat(900)});
    let result = tool_result(
        "events",
        &json!({"cursor":3}),
        json!({"events":vec![event;200],"next":null}),
        &json!(1),
    );
    assert!(result.to_string().len() < 200000);
    let body: Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    let count = body["events"].as_array().unwrap().len();
    assert!(count > 0 && count < 200);
    assert_eq!(body["next"], count + 3);
}
