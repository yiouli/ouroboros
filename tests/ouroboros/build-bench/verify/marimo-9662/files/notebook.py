import marimo

app = marimo.App()


@app.cell
def _():
    import os

    kind = os.path.basename(__file__).split("-")[0]
    if kind == "memory":
        import fsspec

        store = fsspec.filesystem("memory")
        store.store.clear()
        for i in range(1, 401):
            store.pipe(f"/many/file-{i:04d}.txt", b"x")
        for n in (50, 100, 150, 200, 250, 300, 500, 1000):
            for i in range(1, n + 1):
                store.pipe(f"/exact-{n}/e{n}-{i:04d}.txt", b"x")
        for i in range(1, 401):
            store.pipe(f"/zone-{i:04d}/x.txt", b"x")
    else:
        from obstore.store import S3Store

        store = S3Store(
            kind,
            endpoint=os.environ["S3_STAND_IN"],
            region="us-east-1",
            access_key_id="k",
            secret_access_key="s",
            client_options={"allow_http": True},
        )
    print("CONNECTED")
    return


if __name__ == "__main__":
    app.run()
