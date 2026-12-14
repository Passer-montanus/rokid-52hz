"""Ephemeral image-text comparison for an on-device research demonstration.
Only coarse presentation logits leave this process. No identity or embedding storage.
"""
import io
import json
import os
from pathlib import Path
import struct
import sys

os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
import numpy as np
from PIL import Image, ImageOps
import onnxruntime as ort
from tokenizers import Tokenizer

ROOT = Path(__file__).resolve().parent.parent / ".private" / "models"
Image.MAX_IMAGE_PIXELS = 36_000_000
config = json.loads((ROOT / "preprocessor_config.json").read_text())
mean = np.array(config["image_mean"], dtype=np.float32)
std = np.array(config["image_std"], dtype=np.float32)

def session(file):
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 3
    opts.inter_op_num_threads = 1
    opts.log_severity_level = 3
    return ort.InferenceSession(str(ROOT / file), sess_options=opts, providers=["CPUExecutionProvider"])

def norm(x):
    return x / np.maximum(np.linalg.norm(x, axis=-1, keepdims=True), 1e-7)

def vocabulary():
    tokenizer = Tokenizer.from_file(str(ROOT / "tokenizer.json"))
    text = session("text_model_quantized.onnx")
    # The choice is about visual styling. These phrases do not establish gender identity.
    groups = [
      ["a photo of a person with feminine styling", "someone in feminine clothing", "a portrait with feminine fashion and hairstyle"],
      ["a photo of a person with masculine styling", "someone in masculine clothing", "a portrait with masculine fashion and hairstyle"],
      ["a photo of someone in relaxed casual clothing", "a loose and flowing outfit"],
      ["a photo of someone in structured formal clothing", "a tailored and structured outfit"],
    ]
    vectors = []
    for phrases in groups:
        batch = []
        for phrase in phrases:
            ids = np.array([tokenizer.encode(phrase).ids], dtype=np.int64)
            batch.append(norm(text.run(["text_embeds"], {"input_ids": ids})[0])[0])
        vectors.append(norm(np.mean(batch, axis=0)))
    return np.array(vectors)

def tensors(data, boxes):
    with Image.open(io.BytesIO(data)) as src:
        if src.format not in ["JPEG","PNG","WEBP"] or src.width * src.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError("invalid image")
        src.draft("RGB", (1440,1440))
        im = ImageOps.exif_transpose(src).convert("RGB")
        frames = []
        for x,y,w,h in boxes:
            # Use the upper body and visible clothing, avoiding unrelated limbs and background.
            aspect = im.width/im.height
            x0,y0 = x+.5*w, y+min(h*.45, w*aspect*.65)
            side = min(max(w*aspect*1.07,.08), h*1.15,1.15)
            bw = side/aspect
            region=(round(max(0,x0-bw/2)*im.width),round(max(0,y0-side/2)*im.height),
                    round(min(1,x0+bw/2)*im.width),round(min(1,y0+side/2)*im.height))
            patch=im.crop(region).resize((224,224), Image.Resampling.BICUBIC)
            pixels = (np.asarray(patch,dtype=np.float32)/255.0-mean)/std
            frames.append(pixels.transpose(2,0,1))
    return np.ascontiguousarray(frames,dtype=np.float32)

def compare(pixels):
    features=norm(vision.run(["image_embeds"], {"pixel_values":pixels})[0])
    values=features@features_text.T
    return [[round(float(a-b),6),round(float(c-d),6)] for a,b,c,d in values]

def respond(obj):
    print(json.dumps(obj,allow_nan=False,separators=(",",":")),flush=True)

features_text=vocabulary()
vision=session("vision_model_quantized.onnx")
compare(np.zeros((1,3,224,224),dtype=np.float32))
respond({"ready":True})
while True:
    header=sys.stdin.buffer.read(8)
    if len(header)!=8:break
    length,size=struct.unpack(">II",header)
    if not 0<length<=8192 or not 0<size<=8388608: break
    raw=sys.stdin.buffer.read(length)
    img=sys.stdin.buffer.read(size)
    try:
        boxes=json.loads(raw)
        if not 1<=len(boxes)<=12:raise ValueError("invalid count")
        respond({"values":compare(tensors(img,boxes))})
    except Exception:
        respond({"error":"style_unavailable"})
    finally:
        del img,raw
