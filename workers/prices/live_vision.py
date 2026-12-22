"""Run the image-only contract against a local vision model on a synthetic table."""
from time import monotonic

import fitz
import httpx

from vision import read_page
from extract import siemens, reconcile


def synthetic_post(url, *, headers, json, timeout):
    # The CI runner cold-loads the local model on CPU. Allow extra read time
    # only for this generated page, within the workflow's 15-minute limit.
    budget = httpx.Timeout(timeout, connect=10, read=480)
    start = monotonic()
    try:
        response = httpx.post(url, headers=headers, json=json, timeout=budget)
        response.raise_for_status()
    except httpx.HTTPError as exc:
        print('Synthetic vision transport failure', type(exc).__name__,
              getattr(getattr(exc, 'response', None), 'status_code', None))
        raise
    finally:
        print('Synthetic vision elapsed seconds', round(monotonic() - start, 1))
    # This diagnostic is confined to the generated fixture. Never log
    # customer images, headers or model output in the production worker.
    print('Synthetic output', repr(response.json()['choices'][0]['message']['content'])[:1000])
    return response


def run():
    doc = fitz.open()
    page = doc.new_page(width=560, height=230)
    page.insert_text((30,42),'MCB  with C characteristics  7500A',fontsize=17)
    for x, label, value in [(60,'Poles','1P,'),(268,'Amps','1'),(355,'Reference','5SL61017RC'),
                            (444,'MRP','732.-'),(510,'Pack','1/12')]:
        page.insert_text((x,146),label,fontsize=11)
        page.insert_text((x,190),value,fontsize=11)
    page.draw_line((40,158),(545,158))
    png=page.get_pixmap(matrix=fitz.Matrix(2,2)).tobytes()
    candidates=siemens(page)
    readings,status=read_page(png, post=synthetic_post)
    print('Synthetic vision result',status,readings)
    assert len(candidates)==1 and status=='read' and len(readings)==1
    assert readings[0]['display']=='5SL61017RC'
    assert readings[0]['price']==dict(type='LIST',basis='MRP',paise=73200)
    reconcile(candidates,readings,set())
    print('Reconciliation',candidates[0]['status'],candidates[0]['flags'])


if __name__=='__main__':
    run()
