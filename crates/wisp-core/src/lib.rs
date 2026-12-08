//! wisp-core: clean-room implementation of the Wisp v2.1 protocol.
//!

//! Spec (CC BY 4.0) by ading2210 / Mercury Workshop:
//! https://github.com/MercuryWorkshop/wisp-protocol

pub mod error;
pub mod extension;
pub mod frame;
pub mod handshake;
pub mod packet;

pub use error::{Result, WispError};
pub use frame::{encode_packet, Frame};
pub use handshake::{handshake_reject, validate_connect, ServerHandshake};
pub use packet::{CloseReason, Packet, PacketType, StreamKind};
