"""Run the image-only contract against a local vision model on a synthetic table."""
import fitz
from vision import read_page
from extract import siemens, reconcile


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
    readings,status=read_page(png)
    print('Synthetic vision result',status,readings)
    assert len(candidates)==1 and status=='read' and len(readings)==1
    assert readings[0]['display']=='5SL61017RC'
    assert readings[0]['price']==dict(type='LIST',basis='MRP',paise=73200)
    reconcile(candidates,readings,set())
    print('Reconciliation',candidates[0]['status'],candidates[0]['flags'])


if __name__=='__main__':
    run()
