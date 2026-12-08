#!/usr/bin/env python3
"""Inspect and edit Cocos Creator 2.x .prefab / .fire JSON without the editor (standard library only).

Commands
  tree  FILE [--root ID] [--depth N]        node tree: [id] name pos size scale components
  find  FILE TEXT                           nodes whose name contains TEXT, with their path
  set   FILE ID:key=value ...               x y z sx sy s w h ax ay active opacity color=r,g,b fs lh string
  check FILE                                reference integrity (ids, parent/child, component owners, fileIds)
  uuid  VALUE                               full uuid or .meta path -> compressed class id used in prefabs
  asset PREFIX [--assets DIR]               asset path(s) whose uuid (or sub-asset uuid) starts with PREFIX
  copy  SRC ID DST PARENT [--handler NAME] [--component CLASS_ID]
                                            copy a node subtree between prefabs; click events are
                                            re-targeted to DST's root (and optional handler/component)

Edits keep the file's JSON layout (2-space indent, trailing newline as before) and refuse
files whose layout would change, so diffs stay minimal.
"""
import argparse
import copy as copylib
import json
import os
import random
import string
import sys

B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"


def load(path):
    raw = open(path, encoding="utf-8").read()
    data = json.loads(raw)
    trailing = raw.endswith("\n")
    if dump(data, trailing) != raw:
        raise SystemExit("%s is not in Creator's 2-space JSON layout; refusing to rewrite it." % path)
    return data, trailing


def dump(data, trailing):
    return json.dumps(data, indent=2, ensure_ascii=False) + ("\n" if trailing else "")


def save(path, data, trailing):
    with open(path, "w", encoding="utf-8") as f:
        f.write(dump(data, trailing))


def is_node(o):
    return isinstance(o, dict) and o.get("__type__") in ("cc.Node", "cc.Scene", "cc.PrivateNode")


def comp_desc(d, ref):
    o = d[ref["__id__"]]
    t = o["__type__"].replace("cc.", "")
    if o["__type__"] == "cc.Label":
        t += ' "%s" fs=%s lh=%s' % (o.get("_string"), o.get("_fontSize"), o.get("_lineHeight"))
    elif o["__type__"] == "cc.Sprite":
        t += " sf=%s" % ((o.get("_spriteFrame") or {}).get("__uuid__", "") or "-")[:8]
    elif o["__type__"] == "cc.Widget":
        t += " align=%s" % o.get("_alignFlags")
    elif o["__type__"] == "sp.Skeleton":
        t += " data=%s anim=%s" % (((o.get("_N$skeletonData") or {}).get("__uuid__") or "-")[:8], o.get("defaultAnimation"))
    return t


def node_line(d, i):
    n = d[i]
    a = n.get("_trs", {}).get("array", [0] * 10)
    size = n.get("_contentSize", {})
    return "[%d] %s%s pos=(%g,%g) size=%gx%g scale=%g,%g  %s" % (
        i, n.get("_name"), "" if n.get("_active", True) else " (INACTIVE)", a[0], a[1],
        size.get("width", 0), size.get("height", 0), a[7], a[8],
        "; ".join(comp_desc(d, c) for c in n.get("_components", [])))


def node_path(d, i):
    parts = []
    while i is not None and is_node(d[i]):
        parts.append(d[i].get("_name", "?"))
        parent = d[i].get("_parent")
        i = parent["__id__"] if parent else None
    return "/".join(reversed(parts))


def root_id(d):
    for i, o in enumerate(d):
        if is_node(o) and not o.get("_parent"):
            return i
    return 1


def cmd_tree(args):
    d = json.load(open(args.file, encoding="utf-8"))

    def walk(i, depth):
        print("  " * depth + node_line(d, i))
        if args.depth is None or depth < args.depth:
            for c in d[i].get("_children", []):
                walk(c["__id__"], depth + 1)
    walk(args.root if args.root is not None else root_id(d), 0)


def cmd_find(args):
    d = json.load(open(args.file, encoding="utf-8"))
    for i, o in enumerate(d):
        if is_node(o) and args.text.lower() in (o.get("_name") or "").lower():
            print("%s\n    %s" % (node_line(d, i), node_path(d, i)))


def num(v):
    f = float(v)
    return int(f) if f == int(f) else f


def cmd_set(args):
    d, trailing = load(args.file)
    for spec in args.edits:
        try:
            target, kv = spec.split(":", 1)
            key, value = kv.split("=", 1)
            i = int(target)
        except ValueError:
            raise SystemExit("Bad edit %r (use ID:key=value)" % spec)
        n = d[i]
        if not is_node(n):
            raise SystemExit("[%d] is %s, not a node" % (i, n.get("__type__")))
        trs = n.get("_trs", {}).get("array")
        slots = {"x": [0], "y": [1], "z": [2], "sx": [7], "sy": [8], "s": [7, 8]}
        if key in slots:
            for j in slots[key]:
                trs[j] = num(value)
        elif key in ("w", "h"):
            n["_contentSize"]["width" if key == "w" else "height"] = num(value)
        elif key in ("ax", "ay"):
            n["_anchorPoint"]["x" if key == "ax" else "y"] = num(value)
        elif key == "active":
            n["_active"] = value.lower() in ("1", "true", "yes", "on")
        elif key == "opacity":
            n["_opacity"] = int(value)
        elif key == "color":
            r, g, b = (int(x) for x in value.split(","))
            n["_color"].update(r=r, g=g, b=b)
        elif key in ("fs", "lh", "string"):
            labels = [d[c["__id__"]] for c in n.get("_components", []) if d[c["__id__"]]["__type__"] == "cc.Label"]
            if not labels:
                raise SystemExit("[%d] %s has no cc.Label" % (i, n.get("_name")))
            lab = labels[0]
            if key == "string":
                lab["_string"] = lab["_N$string"] = value
            else:
                lab["_fontSize" if key == "fs" else "_lineHeight"] = int(value)
        else:
            raise SystemExit("Unknown key %r" % key)
        print("[%d] %s %s=%s" % (i, n.get("_name"), key, value))
    save(args.file, d, trailing)


def refs(value, path=""):
    if isinstance(value, dict):
        if "__id__" in value and len(value) == 1:
            yield path, value["__id__"]
        else:
            for k, v in value.items():
                yield from refs(v, path + "." + k)
    elif isinstance(value, list):
        for k, v in enumerate(value):
            yield from refs(v, "%s[%d]" % (path, k))


def problems_of(d):
    out = []
    for i, o in enumerate(d):
        for path, ref in refs(o):
            if not (0 <= ref < len(d)):
                out.append("[%d]%s -> %d out of range" % (i, path, ref))
        if is_node(o):
            for c in o.get("_components", []):
                owner = d[c["__id__"]].get("node", {}).get("__id__")
                if owner != i:
                    out.append("component [%d] of node [%d] points to node %s" % (c["__id__"], i, owner))
            for c in o.get("_children", []):
                parent = d[c["__id__"]].get("_parent", {}).get("__id__")
                if parent != i:
                    out.append("child [%d] of node [%d] has parent %s" % (c["__id__"], i, parent))
    # Nested prefab instances legitimately repeat their source's fileIds under other roots;
    # a clash only matters inside one root.
    pairs = [(o.get("root", {}).get("__id__"), o["fileId"]) for o in d
             if isinstance(o, dict) and o.get("__type__") == "cc.PrefabInfo" and o.get("fileId")]
    dupes = {"%s@root[%s]" % (f, r) for r, f in pairs if pairs.count((r, f)) > 1}
    if dupes:
        out.append("duplicate PrefabInfo fileIds within one root: %s" % ", ".join(sorted(dupes)))
    return out


def cmd_check(args):
    d = json.load(open(args.file, encoding="utf-8"))
    probs = problems_of(d)
    for p in probs:
        print(p)
    print("%s: %s" % (args.file, "OK" if not probs else "%d problem(s)" % len(probs)))
    sys.exit(1 if probs else 0)


def compress(uuid):
    u = uuid.replace("-", "")
    if len(u) != 32:
        raise SystemExit("Not a full uuid: %s" % uuid)
    out = u[:5]
    for k in range(5, 32, 3):
        v = int(u[k:k + 3], 16)
        out += B64[v >> 6] + B64[v & 63]
    return out


def cmd_uuid(args):
    value = args.value
    if value.endswith(".meta") or os.path.exists(value + ".meta"):
        meta = value if value.endswith(".meta") else value + ".meta"
        value = json.load(open(meta, encoding="utf-8"))["uuid"]
    print("%s -> %s" % (value, compress(value)))


def cmd_asset(args):
    prefix = args.prefix.lower()
    for root, _, files in os.walk(args.assets):
        for name in files:
            if not name.endswith(".meta"):
                continue
            path = os.path.join(root, name)
            try:
                meta = json.load(open(path, encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if str(meta.get("uuid", "")).lower().startswith(prefix):
                print(path[:-5])
            for sub, sm in (meta.get("subMetas") or {}).items():
                if str(sm.get("uuid", "")).lower().startswith(prefix):
                    print("%s  (sub-asset %s)" % (path[:-5], sub))


def cmd_copy(args):
    src = json.load(open(args.src, encoding="utf-8"))
    dst, trailing = load(args.dst)
    if not is_node(src[args.id]) or not is_node(dst[args.parent]):
        raise SystemExit("ID and PARENT must be nodes")
    order = []

    def collect(i):
        if i in order:
            return
        order.append(i)
        o = src[i]
        for key, value in o.items():
            if key in ("_parent", "node", "root", "asset"):
                continue
            if key == "target" and o["__type__"] == "cc.ClickEvent":
                continue
            for _, ref in refs(value):
                collect(ref)
    collect(args.id)
    base = len(dst)
    remap = {old: base + k for k, old in enumerate(order)}
    used = {o.get("fileId") for o in dst if isinstance(o, dict)}

    def file_id():
        while True:
            f = "".join(random.choice(string.ascii_letters + string.digits + "+/") for _ in range(22))
            if f not in used:
                used.add(f)
                return f

    def remapped(v):
        if isinstance(v, dict):
            if "__id__" in v and len(v) == 1:
                return {"__id__": remap.get(v["__id__"], v["__id__"])}
            return {k: remapped(x) for k, x in v.items()}
        if isinstance(v, list):
            return [remapped(x) for x in v]
        return v

    dst_root = root_id(dst)
    for old in order:
        o = copylib.deepcopy(src[old])
        t = o.get("__type__")
        if t == "cc.PrefabInfo":
            o.update(root={"__id__": dst_root}, asset={"__id__": 0}, fileId=file_id())
        elif t == "cc.ClickEvent":
            o["target"] = {"__id__": dst_root}
            if args.component:
                o["_componentId"] = args.component
            if args.handler:
                o["handler"] = args.handler
        else:
            o = remapped(o)
            if "node" in src[old]:
                o["node"] = {"__id__": remap[src[old]["node"]["__id__"]]}
        if old == args.id:
            o["_parent"] = {"__id__": args.parent}
        if "_id" in o:
            o["_id"] = ""
        dst.append(o)
    dst[args.parent].setdefault("_children", []).append({"__id__": remap[args.id]})
    probs = problems_of(dst)
    if probs:
        raise SystemExit("Copy would break references:\n" + "\n".join(probs))
    save(args.dst, dst, trailing)
    print("Copied [%d] %s -> [%d] under [%d] %s (%d objects)" % (
        args.id, src[args.id].get("_name"), remap[args.id], args.parent, dst[args.parent].get("_name"), len(order)))


def main():
    for stream in (sys.stdout, sys.stderr):  # UTF-8 out, also where Windows would use its code page
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("tree")
    t.add_argument("file")
    t.add_argument("--root", type=int)
    t.add_argument("--depth", type=int)
    t.set_defaults(func=cmd_tree)
    f = sub.add_parser("find")
    f.add_argument("file")
    f.add_argument("text")
    f.set_defaults(func=cmd_find)
    s = sub.add_parser("set")
    s.add_argument("file")
    s.add_argument("edits", nargs="+")
    s.set_defaults(func=cmd_set)
    c = sub.add_parser("check")
    c.add_argument("file")
    c.set_defaults(func=cmd_check)
    u = sub.add_parser("uuid")
    u.add_argument("value")
    u.set_defaults(func=cmd_uuid)
    a = sub.add_parser("asset")
    a.add_argument("prefix")
    a.add_argument("--assets", default="assets")
    a.set_defaults(func=cmd_asset)
    cp = sub.add_parser("copy")
    cp.add_argument("src")
    cp.add_argument("id", type=int)
    cp.add_argument("dst")
    cp.add_argument("parent", type=int)
    cp.add_argument("--handler")
    cp.add_argument("--component")
    cp.set_defaults(func=cmd_copy)
    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
