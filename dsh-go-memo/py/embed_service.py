#!/usr/bin/env python3
# 向量 sidecar：常驻一个进程，stdin/stdout 一行一个 JSON。
#  ├─ 只干一件事：文本 → 512 维向量（bge-small-zh-v1.5，int8 量化，纯 CPU）
#  ├─ 模型只加载一次，加载完先报一行 ready，之后按请求干活
#  └─ 任何异常都吞掉、回一行错误 JSON 继续等下一行 —— 记忆坏了也不能把对话拖死
#
# 协议（每行一个 JSON，行尾 \n）：
#   进：{"id":1,"op":"embed","texts":["..."],"kind":"query|doc"}
#   出：{"id":1,"ok":true,"vectors":[[...]]}
#   进：{"op":"ping"}   → 出：{"ok":true,"ready":true,"dim":512}
#
# 两个容易踩的点（实测出来的，别改）：
#   · 池化必须取 CLS（last_hidden_state[:,0]）再 L2 归一化，不是 mean pooling
#   · query 侧要加指令前缀，document 侧不加，两边混用会明显掉点
import json
import os
import select
import sys

MAX_LINE_BYTES = 1024 * 1024  # 单行上限 1MB：超了排空回错误，不让内存被喂爆
MAX_TEXTS = 256               # 一次请求最多几条
MAX_CHARS = 4000              # 单条正文最多几个字（再长截断，模型反正只看 512 token）
MAX_SEQ = 512
BATCH = 16
QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：'

MODEL_DIR = None  # 由 main() 里的 argv 决定


def emit(obj):
    """回一行 JSON。stdout 只走协议，日志一律走 stderr。"""
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(',', ':')) + '\n')
    sys.stdout.flush()


def read_line(stdin):
    """读一行，带 1MB 上限。

    返回 (bytes|None, truncated)：None 表示 EOF；truncated=True 表示这行超长，
    剩余部分已经被吃掉（否则下一轮会把这行残骸当成新请求解析）。
    """
    chunk = stdin.readline(MAX_LINE_BYTES + 1)
    if not chunk:
        return None, False
    if chunk.endswith(b'\n') or len(chunk) <= MAX_LINE_BYTES:
        return chunk, False
    # 超长：把这一行剩下的字节读掉丢掉，保证下次从新行开始
    while True:
        rest = stdin.readline(MAX_LINE_BYTES)
        if not rest or rest.endswith(b'\n'):
            break
    return chunk[:MAX_LINE_BYTES], True


class Embedder:
    """模型 + 分词器。加载失败就把自己标成 broken，之后每个请求都回错误。"""

    def __init__(self, model_dir):
        self.dim = 0
        self.error = ''
        self.session = None
        self.tok = None
        try:
            import numpy as np
            import onnxruntime as ort
            from tokenizers import Tokenizer

            self.np = np
            self.session = ort.InferenceSession(
                f'{model_dir}/model_q8.onnx',
                providers=['CPUExecutionProvider'],
            )
            self.tok = Tokenizer.from_file(f'{model_dir}/tokenizer.json')
            self.tok.enable_truncation(max_length=MAX_SEQ)
            self.tok.enable_padding(pad_id=0, pad_token='[PAD]')
            shape = self.session.get_outputs()[0].shape
            self.dim = int(shape[-1]) if shape and isinstance(shape[-1], int) else 512
        except Exception as e:  # noqa: BLE001 —— 加载失败不退出，留着进程继续报错
            self.error = f'{type(e).__name__}: {e}'

    @property
    def ok(self):
        return self.session is not None and self.tok is not None

    def embed(self, texts, kind):
        np = self.np
        if kind == 'query':
            texts = [QUERY_PREFIX + t for t in texts]
        out = []
        for i in range(0, len(texts), BATCH):
            enc = self.tok.encode_batch(texts[i:i + BATCH])
            feeds = {
                'input_ids': np.array([e.ids for e in enc], dtype=np.int64),
                'attention_mask': np.array([e.attention_mask for e in enc], dtype=np.int64),
                'token_type_ids': np.array([e.type_ids for e in enc], dtype=np.int64),
            }
            hid = self.session.run(['last_hidden_state'], feeds)[0]
            vec = hid[:, 0, :]  # CLS pooling
            norm = np.linalg.norm(vec, axis=1, keepdims=True)
            norm[norm == 0] = 1.0
            vec = vec / norm  # L2 归一化：之后余弦 = 点积
            # 保留 6 位小数：省 1/3 的字节，检索排序基本无差别
            out.extend(np.round(vec, 6).astype(np.float32).tolist())
        return out


def handle(req, emb):
    op = req.get('op')
    if op == 'ping':
        return {'ok': True, 'ready': emb.ok, 'dim': emb.dim}
    if op != 'embed':
        return {'ok': False, 'error': f'unknown op: {op!r}'}
    if not emb.ok:
        return {'ok': False, 'error': f'model not loaded: {emb.error}'}
    texts = req.get('texts')
    if not isinstance(texts, list):
        return {'ok': False, 'error': 'texts must be a list'}
    kind = 'query' if req.get('kind') == 'query' else 'doc'
    clean = []
    for t in texts[:MAX_TEXTS]:
        if isinstance(t, str):
            t = t.strip()
            if t:
                clean.append(t[:MAX_CHARS])
    if not clean:
        return {'ok': True, 'vectors': []}
    return {'ok': True, 'vectors': emb.embed(clean, kind), 'kind': kind}


def main():
    global MODEL_DIR
    # 模型目录：命令行参数优先，其次跟脚本同级目录的上一层约定（$DSH_HOME/memo/models/...）
    MODEL_DIR = sys.argv[1] if len(sys.argv) > 1 else ''
    emb = Embedder(MODEL_DIR)
    if emb.ok:
        emit({'ok': True, 'ready': True, 'dim': emb.dim})
    else:
        emit({'ok': False, 'ready': False, 'error': f'model not loaded: {emb.error}'})

    # 空闲自动退出：解决「进程起来了就永远占着内存」。
    #
    # 实测问题：重启引擎、或者任何新建的 Node 进程调用推理，都会 spawn 一个 sidecar；
    # 旧的如果没被 shutdown 就变成孤儿。手机上实测同时看到过两个：
    # 37.7MB + 105MB。对「轻量化」定位来说是硬伤。
    #
    # 现在：超过 IDLE_TIMEOUT 秒没有请求就自己退出，把 37MB 内存还回去。
    # 下次要用时 Node 侧会自动重建（冷启动 488ms，一次性代价）。
    IDLE_TIMEOUT = int(os.environ.get('DSH_MEMO_IDLE_TIMEOUT', '300'))

    stdin = sys.stdin.buffer
    while True:
        try:
            # select 等可读；超时说明长时间没人用，收工
            ready, _, _ = select.select([stdin], [], [], IDLE_TIMEOUT)
            if not ready:
                break
            raw, truncated = read_line(stdin)
        except Exception as e:  # noqa: BLE001
            emit({'ok': False, 'error': f'read failed: {type(e).__name__}: {e}'})
            break
        if raw is None:
            break  # 父进程关了 stdin，体面收工
        if truncated:
            emit({'ok': False, 'error': f'line too long (>{MAX_LINE_BYTES} bytes), dropped'})
            continue
        line = raw.decode('utf-8', 'replace').strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            if not isinstance(req, dict):
                raise ValueError('request must be a JSON object')
            rid = req.get('id') if isinstance(req.get('id'), (int, str)) else None
            resp = handle(req, emb)
        except Exception as e:  # noqa: BLE001 —— 单行出事只算这一行的事
            resp = {'ok': False, 'error': f'{type(e).__name__}: {e}'}
        if rid is not None:
            resp['id'] = rid
        emit(resp)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass