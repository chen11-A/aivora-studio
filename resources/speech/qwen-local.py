"""Experimental local Qwen adapter; no downloads, remote code, or network."""
import ctypes as c
import errno
import hashlib
import json
import os
import pathlib
import re
import socket
import sys
import unicodedata
import wave

def isolate():
    if sys.platform != "linux":
        raise RuntimeError("Linux-only offline runtime")
    lib = c.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [c.c_uint32]
    lib.seccomp_init.restype = c.c_void_p
    lib.seccomp_rule_add.argtypes = [c.c_void_p,c.c_uint32,c.c_int,c.c_uint]
    lib.seccomp_syscall_resolve_name.argtypes = [c.c_char_p]
    lib.seccomp_load.argtypes = [c.c_void_p]
    ctx = lib.seccomp_init(0x7fff0000)
    if not ctx:
        raise RuntimeError("seccomp unavailable")
    for name in (b"socket",b"connect",b"sendto",b"sendmsg",b"sendmmsg",b"io_uring_setup"):
        number = lib.seccomp_syscall_resolve_name(name)
        if number < 0 or lib.seccomp_rule_add(ctx,0x50000|errno.EPERM,number,0):
            raise RuntimeError("seccomp rule rejected")
    if lib.seccomp_load(ctx):
        raise RuntimeError("seccomp load failed")
    try:
        socket.socket(socket.AF_INET,socket.SOCK_STREAM)
    except PermissionError:
        pass
    else:
        raise RuntimeError("offline isolation failed")

ASR = {
 "config.json": "9eecf6f1b383e343889c2e6010e632590fa57d4bc678e151c7d6a160a0dfb04a",
 "generation_config.json": "9939fc9388b79bd70757f938b87381e817173d6a6158f5af6506c0b73e775c3c",
 "processor_config.json": "bc0b230081b44e629dd5b9045b78495615c1831b4b9f4cffe97bd37e82a6156a",
 "tokenizer_config.json": "945e980986de2ca7768f3326bfdbb4fbea3406f972b8ae0be233089f2b253c11",
 "chat_template.jinja": "f50e6b694fbf4a683206e37869990d68333fe95d285730f084c838a34b0d98c2",
 "model.safetensors": "d3f212dd20abecd315d830bc54ae3865e56ebfc3276484e57b771288ba27fd35",
 "tokenizer.json": "fe1fad59be22a41ee293363fcf95fdedbc7c93f3b49270b1d2e18bd1399a7a05"}
ALIGN = {
 "config.json":"74b91ca23584bdebd82ffaaeb21f72444baa2dd8",
 "chat_template.jinja":"1d6020e0ee6f66499d674a3fc2bbae5a99482c0e",
 "processor_config.json":"a07dff48032bed341260501d6688036c6fd7f3ef",
 "tokenizer_config.json":"aa62b6c06ab8a704dc0895420fb1d2515954a49c",
 "model.safetensors":"00568245ceca5af1991d28562a75fe1ddc9bfeb041c27fda66947ea05c47fb86",
 "tokenizer.json":"cadfb9cbd9ff8f4e309075ec6a71b063295ff796afb4b5dbc0fd2873fbb301f2"}
def verify(path,pins):
    entries = set(x.name for x in path.iterdir())
    if not set(pins)<=entries or entries-set(pins)-{"README.md",".gitattributes","LICENSE"}:
        raise RuntimeError("model directory differs from pinned manifest")
    for name, expected in pins.items():
        file=path/name
        if not file.is_file() or file.is_symlink():
            raise RuntimeError("regular model files required")
        if len(expected)==40:
            data=file.read_bytes()
            actual=hashlib.sha1(b"blob "+str(len(data)).encode()+b"\0"+data).hexdigest()
        else:
            with file.open("rb") as stream:
                actual=hashlib.file_digest(stream,"sha256").hexdigest()
        if actual!=expected:
            raise RuntimeError("model file hash differs: "+name)
def lexical(value, language):
    normalized=unicodedata.normalize("NFKC",value).lower()
    if language=="English":
        return " ".join("".join(ch for ch in token if ch.isalnum()) for token in normalized.split() if any(ch.isalnum() for ch in token))
    return "".join(ch for ch in normalized if ch.isalnum())
def main():
    isolate()
    os.environ.update(HF_HUB_OFFLINE="1",HF_HUB_DISABLE_TELEMETRY="1",TRANSFORMERS_OFFLINE="1",DO_NOT_TRACK="1",OMP_NUM_THREADS="4",MKL_NUM_THREADS="4",TOKENIZERS_PARALLELISM="false")
    wav,asr,align,spec=map(pathlib.Path,sys.argv[1:])
    verify(asr,ASR)
    verify(align,ALIGN)
    from importlib.metadata import version
    if version("torch")!="2.7.1+cpu" or version("transformers")!="5.27.1":
        raise RuntimeError("experimental pinned CPU runtime mismatch")
    import numpy as np
    import torch
    from transformers import AutoProcessor,AutoModelForMultimodalLM,AutoModelForTokenClassification
    torch.set_num_threads(4)
    torch.set_num_interop_threads(1)
    with wave.open(str(wav),"rb") as w:
        if (w.getframerate(),w.getnchannels(),w.getsampwidth())!=(16000,1,2):
            raise RuntimeError("expected 16kHz mono PCM16")
        count=w.getnframes()
        if not 0<count<=16*16000:
            raise RuntimeError("experimental clip limit exceeded")
        pcm=w.readframes(count)
    s=np.frombuffer(pcm,dtype="<i2").astype("float32")/32768
    if not np.any(s) or float(np.max(np.abs(s)))<0.002:
        raise RuntimeError("no usable speech signal; not verified")
    def model(cls, directory):
        return cls.from_pretrained(str(directory),dtype=torch.bfloat16,local_files_only=True,trust_remote_code=False,use_safetensors=True).eval()
    processor=AutoProcessor.from_pretrained(str(asr),local_files_only=True,trust_remote_code=False)
    network=model(AutoModelForMultimodalLM,asr)
    with torch.inference_mode():
        inputs=processor.apply_transcription_request(audio=s).to(network.device,network.dtype)
        ids=network.generate(**inputs,max_new_tokens=128,do_sample=False)[:,inputs["input_ids"].shape[1]:]
    if not ids.shape[-1] or int(ids[0,-1]) not in network.generation_config.eos_token_id:
        raise RuntimeError("incomplete recognition")
    observed=processor.decode(ids,return_format="parsed")[0]
    # The approved text is read only after independent recognition is complete.
    request=json.loads(spec.read_text())
    lang=observed.get("language")
    transcript=observed.get("transcription","")
    if lang!=request["language"] or not lexical(transcript,lang) or lexical(transcript,lang)!=lexical(request["expected"],lang):
        print(json.dumps({"language":lang,"transcript":transcript,"sampleCount":count,"pcmSha256":hashlib.sha256(pcm).hexdigest(),"words":[]},ensure_ascii=False))
        return
    del network,processor,inputs,ids
    processor=AutoProcessor.from_pretrained(str(align),local_files_only=True,trust_remote_code=False)
    network=model(AutoModelForTokenClassification,align)
    inputs,word_lists=processor.prepare_forced_aligner_inputs(audio=s,transcript=transcript,language=lang)
    inputs=inputs.to(network.device,network.dtype)
    with torch.inference_mode():
        logits=network(**inputs).logits
    marker=network.config.timestamp_token_id
    observed_classes=logits.argmax(dim=-1)[0][inputs["input_ids"][0]==marker].tolist()
    # Upstream decode repairs inversions. Reject such evidence before decoding.
    if len(observed_classes)!=2*len(word_lists[0]) or any(a>b for a,b in zip(observed_classes,observed_classes[1:])):
        raise RuntimeError("raw timestamp order invalid")
    words=processor.decode_forced_alignment(logits=logits,input_ids=inputs["input_ids"],word_lists=word_lists,timestamp_token_id=marker)[0]
    print(json.dumps({"language":lang,"transcript":transcript,"sampleCount":count,"pcmSha256":hashlib.sha256(pcm).hexdigest(),"words":words},ensure_ascii=False))
if __name__=="__main__":
    main()
