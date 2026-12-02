//! The apps' configurations as they are on users' devices and on the wire (pinned by Keel's golden
//! tests against the apps' own builds from before Keel; Cartula, begun on Keel, by its literal values). Not for use in place of the app's own
//! `KEEL`: each app writes its values literally, and asserts them in a test against these, so a typo
//! in either fails (`assert_eq!(KEEL, keel::known::DISCIPLINE)`): a wrong value loses a portable
//! copy's data, the discovery by or pairing with PCs on older builds.

use crate::Config;

/// Discipline
pub const DISCIPLINE: Config = Config {
    desktop: crate::desktop::Config { portable_dir: "Discipline-data" },
    sync: crate::sync::Config {
        default_port: 47680,
        code_prefix: "DS1",
        channel_label: "discipline",
        service_type: "_discipline._tcp.local.",
        mdns_host_prefix: "discipline-",
        tls_name: "discipline",
        pair_hash_prefix: "discipline-pair-v2",
        thread_name: "discipline-sync",
    },
};

/// CashGuard
pub const CASHGUARD: Config = Config {
    desktop: crate::desktop::Config { portable_dir: "CashGuard-data" },
    sync: crate::sync::Config {
        default_port: 47652,
        code_prefix: "CG1",
        channel_label: "cashguard",
        service_type: "_cashguard._tcp.local.",
        mdns_host_prefix: "cashguard-",
        tls_name: "cashguard",
        pair_hash_prefix: "cashguard-pair-v2",
        thread_name: "cashguard-sync",
    },
};

/// Cogito
pub const COGITO: Config = Config {
    desktop: crate::desktop::Config { portable_dir: "Cogito-data" },
    sync: crate::sync::Config {
        default_port: 47720,
        code_prefix: "CO1",
        channel_label: "cogito",
        service_type: "_cogito._tcp.local.",
        mdns_host_prefix: "cogito-",
        tls_name: "cogito",
        pair_hash_prefix: "cogito-pair-v2",
        thread_name: "cogito-sync",
    },
};

/// Clavile
pub const CLAVILE: Config = Config {
    desktop: crate::desktop::Config { portable_dir: "Clavile-data" },
    sync: crate::sync::Config {
        default_port: 47750,
        code_prefix: "CL1",
        channel_label: "clavile",
        service_type: "_clavile._tcp.local.",
        mdns_host_prefix: "clavile-",
        tls_name: "clavile",
        pair_hash_prefix: "clavile-pair-v2",
        thread_name: "clavile-sync",
    },
};

/// Cartula (begun on Keel: no build from before it)
pub const CARTULA: Config = Config {
    desktop: crate::desktop::Config { portable_dir: "Cartula-data" },
    sync: crate::sync::Config {
        default_port: 47780,
        code_prefix: "CA1",
        channel_label: "cartula",
        service_type: "_cartula._tcp.local.",
        mdns_host_prefix: "cartula-",
        tls_name: "cartula",
        pair_hash_prefix: "cartula-pair-v2",
        thread_name: "cartula-sync",
    },
};
