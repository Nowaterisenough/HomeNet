use super::get_local_ipv6_for_interface;
use std::net::IpAddr;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

struct Snapshot {
    interface: String,
    addresses: Vec<(String, IpAddr)>,
    checked: Instant,
    value: String,
}

impl Snapshot {
    fn reusable(&self, interface: &str, addresses: &[(String, IpAddr)], now: Instant) -> bool {
        self.interface == interface
            && self.addresses == addresses
            && now.duration_since(self.checked) < Duration::from_secs(60)
    }
}

pub async fn fresh_local_ipv6(interface: String) -> String {
    tokio::task::spawn_blocking(move || get_local_ipv6_for_interface(&interface))
        .await
        .unwrap_or_default()
}

pub async fn display_local_ipv6(interface: String, allow_cached: bool) -> String {
    static CACHE: Mutex<Option<Snapshot>> = Mutex::const_new(None);
    let requested = Instant::now();
    let mut cache = CACHE.lock().await;
    // Native interface enumeration is much cheaper than spawning PowerShell or
    // ifconfig to look up the preferred lifetime and temporary address flags.
    let addresses = tokio::task::spawn_blocking(|| {
        let mut addresses = local_ip_address::list_afinet_netifas().ok()?;
        addresses.sort_unstable();
        Some(addresses)
    })
    .await
    .ok()
    .flatten();
    if let (Some(snapshot), Some(addresses)) = (cache.as_ref(), addresses.as_ref()) {
        if (allow_cached || snapshot.checked >= requested)
            && snapshot.reusable(&interface, addresses, Instant::now())
        {
            return snapshot.value.clone();
        }
    }
    let value = fresh_local_ipv6(interface.clone()).await;
    *cache = addresses.map(|addresses| Snapshot {
        interface,
        addresses,
        checked: Instant::now(),
        value: value.clone(),
    });
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_cache_tracks_network_interface_and_age() {
        let now = Instant::now();
        let snapshot = Snapshot {
            interface: "en0".into(),
            addresses: vec![("en0".into(), "2001:db8::1".parse().unwrap())],
            checked: now,
            value: String::new(),
        };
        assert!(snapshot.reusable("en0", &snapshot.addresses, now + Duration::from_secs(59)));
        assert!(!snapshot.reusable("en1", &snapshot.addresses, now));
        assert!(!snapshot.reusable("en0", &[], now));
        assert!(!snapshot.reusable("en0", &snapshot.addresses, now + Duration::from_secs(60)));
    }
}
