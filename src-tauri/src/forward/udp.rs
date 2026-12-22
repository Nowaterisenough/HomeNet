use super::format_socket_endpoint;
use crate::config::{add_service_log, ForwardRule};
use futures_util::{stream::FuturesUnordered, StreamExt};
use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::UdpSocket;
use tokio::task::JoinHandle;
use tokio::time::{self, Duration, Instant};

const UDP_BUFFER_SIZE: usize = 65_535;
const CLIENT_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_CLIENTS: usize = 256;

struct ClientRelay {
    socket: Arc<UdpSocket>,
    last_activity: Instant,
}

async fn connect_target(target: &str) -> io::Result<Arc<UdpSocket>> {
    let bind = if target.starts_with('[') {
        "[::]:0"
    } else {
        "0.0.0.0:0"
    };
    let socket = UdpSocket::bind(bind).await?;
    socket.connect(target).await?;
    Ok(Arc::new(socket))
}

pub async fn spawn_forwarder(rule: &ForwardRule) -> io::Result<JoinHandle<()>> {
    let listen = format_socket_endpoint(&rule.listen_addr, rule.listen_port, "::");
    let socket = UdpSocket::bind(&listen).await?;
    let target = format_socket_endpoint(&rule.target_ip, rule.target_port, "");
    Ok(tokio::spawn(accept_loop(
        socket,
        target,
        rule.id.clone(),
        MAX_CLIENTS,
        CLIENT_IDLE_TIMEOUT,
    )))
}

// One pending readiness notification per mapping. No per-client receive buffer,
// background task or shared map lock. Both directions extend the idle deadline.
async fn wait_for_reply(
    address: SocketAddr,
    socket: Arc<UdpSocket>,
    deadline: Instant,
) -> (SocketAddr, Result<io::Result<()>, time::error::Elapsed>) {
    (address, time::timeout_at(deadline, socket.readable()).await)
}

async fn accept_loop(
    socket: UdpSocket,
    target: String,
    rule_id: String,
    limit: usize,
    idle: Duration,
) {
    let mut clients = HashMap::<SocketAddr, ClientRelay>::new();
    let mut replies = FuturesUnordered::new();
    let mut buffer = vec![0; UDP_BUFFER_SIZE];
    let mut warn_at = Instant::now();
    loop {
        tokio::select! {
            packet = socket.recv_from(&mut buffer) => {
                let (size, address) = match packet {
                    Ok(packet) => packet,
                    Err(error) => {
                        add_service_log(format!("forward:{rule_id}"), "error", "转发", &format!("UDP [{rule_id}] 接收失败：{error}"));
                        time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                if !clients.contains_key(&address) {
                    if clients.len() >= limit {
                        if Instant::now() >= warn_at {
                            add_service_log(format!("forward:{rule_id}"), "warn", "转发", &format!("UDP [{rule_id}] 已达 {limit} 个会话上限，暂不接收新客户端"));
                            warn_at = Instant::now() + Duration::from_secs(60);
                        }
                        continue;
                    }
                    let target_socket = match connect_target(&target).await {
                        Ok(socket) => socket,
                        Err(error) => {
                            add_service_log(format!("forward:{rule_id}"), "error", "转发", &format!("UDP [{rule_id}] 创建通道失败：{error}"));
                            continue;
                        }
                    };
                    let now = Instant::now();
                    replies.push(wait_for_reply(address, target_socket.clone(), now + idle));
                    clients.insert(address, ClientRelay { socket: target_socket, last_activity: now });
                }
                let relay = clients.get_mut(&address).unwrap();
                match relay.socket.send(&buffer[..size]).await {
                    Ok(_) => relay.last_activity = Instant::now(),
                    Err(error) => add_service_log(format!("forward:{rule_id}"), "debug", "转发", &format!("UDP [{rule_id}] 发送失败：{error}")),
                }
            }
            Some((address, ready)) = replies.next(), if !replies.is_empty() => {
                let relay = clients.get_mut(&address).unwrap();
                match ready {
                    Err(_) if relay.last_activity.elapsed() < idle => {}
                    Err(_) | Ok(Err(_)) => {
                        clients.remove(&address);
                        continue;
                    }
                    Ok(Ok(())) => match relay.socket.try_recv(&mut buffer) {
                        Ok(size) => {
                            relay.last_activity = Instant::now();
                            if let Err(error) = socket.send_to(&buffer[..size], address).await {
                                add_service_log(format!("forward:{rule_id}"), "debug", "转发", &format!("UDP [{rule_id}] 回复失败：{error}"));
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                        Err(error) => {
                            add_service_log(format!("forward:{rule_id}"), "debug", "转发", &format!("UDP [{rule_id}] 读取回复失败：{error}"));
                            clients.remove(&address);
                            continue;
                        }
                    },
                }
                replies.push(wait_for_reply(address, relay.socket.clone(), relay.last_activity + idle));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn client_cap_preserves_existing_mappings_and_idle_slots_are_reclaimed() {
        let bind = "127.0.0.1:0";
        let backend = UdpSocket::bind(bind).await.unwrap();
        let listener = UdpSocket::bind(bind).await.unwrap();
        let endpoint = listener.local_addr().unwrap();
        let first = UdpSocket::bind(bind).await.unwrap();
        let second = UdpSocket::bind(bind).await.unwrap();
        let task = tokio::spawn(accept_loop(
            listener,
            backend.local_addr().unwrap().to_string(),
            "test".into(),
            1,
            Duration::from_millis(300),
        ));
        time::timeout(Duration::from_secs(5), async {
            let mut buffer = vec![0; UDP_BUFFER_SIZE];
            first.send_to(b"first", endpoint).await.unwrap();
            let (_, peer) = backend.recv_from(&mut buffer).await.unwrap();
            second.send_to(b"limited", endpoint).await.unwrap();
            first.send_to(b"still active", endpoint).await.unwrap();
            let (n, again) = backend.recv_from(&mut buffer).await.unwrap();
            assert_eq!(peer, again);
            assert_eq!(&buffer[..n], b"still active");
            backend.send_to(&vec![7; 4096], peer).await.unwrap();
            let n = first.recv(&mut buffer).await.unwrap();
            assert_eq!(&buffer[..n], &[7; 4096]);
            time::sleep(Duration::from_millis(450)).await;
            second.send_to(b"admitted", endpoint).await.unwrap();
            let (n, _) = backend.recv_from(&mut buffer).await.unwrap();
            assert_eq!(&buffer[..n], b"admitted");
        })
        .await
        .unwrap();
        task.abort();
    }
}
