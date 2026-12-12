pub mod manager;
pub mod system;
pub mod tcp;
pub mod udp;

fn format_socket_endpoint(host: &str, port: u16, default_host: &str) -> String {
    let normalized = if host.trim().is_empty() {
        default_host
    } else {
        host.trim()
    };
    if normalized.contains(':') && !normalized.starts_with('[') {
        format!("[{}]:{}", normalized, port)
    } else {
        format!("{}:{}", normalized, port)
    }
}
