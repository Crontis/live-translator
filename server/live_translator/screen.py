"""Reads Chinese text in video frames with Apple Vision (runs on the Neural Engine, ~0.15 s
per 1080p frame on an M1 Max), so it can be translated and drawn over the picture."""

from __future__ import annotations

import re

CJK = re.compile(r"[㐀-鿿]")


def mostly_chinese(text: str) -> bool:
    """At least 2 Chinese characters making up 30 % of the line. Drops English UI text that
    the recognizer misreads with a stray character (e.g. "～図 NoderMommal", a Photoshop toolbar)."""
    han = len(CJK.findall(text))
    chars = len(re.sub(r"\s", "", text))
    return han >= 2 and han >= 0.3 * chars


def read_text(jpeg: bytes, min_confidence: float = 0.25) -> list[dict]:
    """Lines of text that contain Chinese, as {"zh", "box": [x, y, w, h]} with the box in
    0..1 of the frame, origin top left."""
    import objc
    import Vision
    from Foundation import NSData

    with objc.autorelease_pool():
        data = NSData.dataWithBytes_length_(jpeg, len(jpeg))
        handler = Vision.VNImageRequestHandler.alloc().initWithData_options_(data, None)
        req = Vision.VNRecognizeTextRequest.alloc().init()
        req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
        req.setRecognitionLanguages_(["zh-Hans", "en-US"])
        req.setUsesLanguageCorrection_(True)
        ok, _ = handler.performRequests_error_([req], None)
        out = []
        for obs in (req.results() or []) if ok else []:
            cand = obs.topCandidates_(1)[0]
            text = str(cand.string()).strip()
            if cand.confidence() < min_confidence or not mostly_chinese(text):
                continue
            b = obs.boundingBox()  # 0..1, origin bottom left
            x, y, w, h = b.origin.x, b.origin.y, b.size.width, b.size.height
            out.append({"zh": text, "box": [round(x, 4), round(1 - y - h, 4), round(w, 4), round(h, 4)]})
        return out
