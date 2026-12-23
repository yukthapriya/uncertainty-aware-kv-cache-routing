FROM rust:1-slim-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/rust_scorer /usr/local/bin/rust_scorer
RUN useradd --system --no-create-home scorer
USER scorer
ENV RUST_SCORER_PORT=9000 RUST_SCORER_HOST=0.0.0.0
EXPOSE 9000
HEALTHCHECK --interval=5s --timeout=2s --retries=10 CMD curl -fsS http://127.0.0.1:${RUST_SCORER_PORT}/health || exit 1
CMD ["rust_scorer"]
