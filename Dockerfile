FROM rust:latest AS builder

WORKDIR /app
COPY Cargo.toml ./
COPY src ./src

RUN cargo build --release

FROM ubuntu:24.04

RUN apt-get update && apt-get install -y \
    openvpn \
    curl \
    ca-certificates \
    iptables \
    iproute2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /app/target/release/vpn-proxy /app/vpn-proxy
COPY entrypoint.sh ./
RUN chmod +x entrypoint.sh

EXPOSE 8888

ENTRYPOINT ["/app/entrypoint.sh"]
