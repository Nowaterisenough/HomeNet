use super::format_socket_endpoint;
use crate::config::{add_service_log, ForwardRule};
use tokio::io;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

pub async fn spawn_forwarder(rule: &ForwardRule) -> io::Result<JoinHandle<()>> {
    let listen = format_socket_endpoint(&rule.listen_addr, rule.listen_port, "::");
    let listener = TcpListener::bind(&listen).await?;
    let target = format_socket_endpoint(&rule.target_ip, rule.target_port, "");
    let rule_id = rule.id.clone();
    Ok(tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((incoming, _)) => {
                    let target = target.clone();
                    let id = rule_id.clone();
                    tokio::spawn(async move { relay(incoming, &target, &id).await });
                }
                Err(error) => {
                    add_service_log(
                        format!("forward:{rule_id}"),
                        "error",
                        "转发",
                        &format!("转发规则 [{rule_id}] 接收连接失败：{error}"),
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        }
    }))
}

/// Bidirectional TCP relay between an incoming client and the target server.
async fn relay(mut incoming: TcpStream, target_addr: &str, rule_id: &str) {
    let mut target = match TcpStream::connect(target_addr).await {
        Ok(t) => t,
        Err(e) => {
            add_service_log(
                format!("forward:{rule_id}"),
                "error",
                "转发",
                &format!(
                    "转发规则 [{}] 连接目标 {} 失败：{}",
                    rule_id, target_addr, e
                ),
            );
            return;
        }
    };

    add_service_log(
        format!("forward:{rule_id}"),
        "debug",
        "转发",
        &format!("转发规则 [{}] 数据转发开始 → {}", rule_id, target_addr),
    );

    // A half-close in one direction must still allow the peer to finish its reply.
    if let Err(error) = io::copy_bidirectional(&mut incoming, &mut target).await {
        add_service_log(
            format!("forward:{rule_id}"),
            "debug",
            "转发",
            &format!("转发规则 [{rule_id}] 数据转发异常：{error}"),
        );
    }

    add_service_log(
        format!("forward:{rule_id}"),
        "debug",
        "转发",
        &format!("转发规则 [{}] 数据转发结束", rule_id),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn forwards_distinct_request_and_reply_with_and_without_a_half_close() {
        for half_close in [false, true] {
            let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let target = backend.local_addr().unwrap().to_string();
            let client = async {
                let mut client = TcpStream::connect(proxy.local_addr().unwrap())
                    .await
                    .unwrap();
                client.write_all(b"request").await.unwrap();
                if half_close {
                    client.shutdown().await.unwrap();
                }
                let mut reply = Vec::new();
                client.read_to_end(&mut reply).await.unwrap();
                assert_eq!(reply, vec![42; 65536]);
            };
            let forward = async {
                let (incoming, _) = proxy.accept().await.unwrap();
                relay(incoming, &target, "test").await;
            };
            let server = async {
                let (mut server, _) = backend.accept().await.unwrap();
                let mut request = [0; 7];
                server.read_exact(&mut request).await.unwrap();
                assert_eq!(&request, b"request");
                if half_close {
                    assert_eq!(server.read(&mut request).await.unwrap(), 0);
                }
                server.write_all(&vec![42; 65536]).await.unwrap();
            };
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                tokio::join!(client, forward, server);
            })
            .await
            .unwrap();
        }
    }
}
