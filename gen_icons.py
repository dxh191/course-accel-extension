import struct, zlib, os

def write_png(path, size, pixels):
    # pixels: list of rows, each row list of (r,g,b,a)
    raw = bytearray()
    for row in pixels:
        raw.append(0)  # filter type 0
        for (r, g, b, a) in row:
            raw += bytes((r, g, b, a))
    compressed = zlib.compress(bytes(raw), 9)

    def chunk(typ, data):
        c = struct.pack(">I", len(data)) + typ + data
        crc = zlib.crc32(typ + data) & 0xffffffff
        return c + struct.pack(">I", crc)

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    with open(path, "wb") as f:
        f.write(sig)
        f.write(chunk(b"IHDR", ihdr))
        f.write(chunk(b"IDAT", compressed))
        f.write(chunk(b"IEND", b""))

def sign(ax, ay, bx, by, cx, cy):
    return (ax - cx) * (by - cy) - (bx - cx) * (ay - cy)

def in_tri(px, py, a, b, c):
    d1 = sign(px, py, a[0], a[1], b[0], b[1])
    d2 = sign(px, py, b[0], b[1], c[0], c[1])
    d3 = sign(px, py, c[0], c[1], a[0], a[1])
    has_neg = (d1 < 0) or (d2 < 0) or (d3 < 0)
    has_pos = (d1 > 0) or (d2 > 0) or (d3 > 0)
    return not (has_neg and has_pos)

def make_icon(size):
    bg = (43, 108, 255, 255)   # 蓝
    fg = (255, 255, 255, 255)  # 白
    s = float(size)
    t1 = [(0.28*s, 0.30*s), (0.28*s, 0.70*s), (0.52*s, 0.50*s)]
    t2 = (0.50*s, 0.30*s), (0.50*s, 0.70*s), (0.74*s, 0.50*s)
    rows = []
    for y in range(size):
        row = []
        for x in range(size):
            if in_tri(x, y, *t1) or in_tri(x, y, *t2):
                row.append(fg)
            else:
                row.append(bg)
        rows.append(row)
    return rows

here = os.path.dirname(os.path.abspath(__file__))
out = os.path.join(here, "icons")
os.makedirs(out, exist_ok=True)
for size in (16, 48, 128):
    write_png(os.path.join(out, f"icon{size}.png"), size, make_icon(size))
    print("wrote", size)
