from html import escape
from io import BytesIO
from openpyxl import Workbook
from openpyxl.styles import PatternFill
from playwright.sync_api import sync_playwright


def amount(n):
    return f'{n//100}.{n%100:02d}'


def grid(job):
    makes=job['makes']
    yield ['Panel / feeder','Item','Qty']+[m+' · '+label for m in makes for label in ['Cat no','List INR','Disc %','Net','Total']],set()
    notes=[]
    for line in job['lines']:
        row=[line['panel']+' / '+line['feeder'],line['item'],line['qty']]
        values=[c['total'] for c in line['cells'] if c['total'] is not None and c['make'] in makes]
        highlight=set()
        for m in makes:
            c=next((x for x in line['cells'] if x['make']==m),None)
            if not c:
                row+=['—']*5
                continue
            s=c['source']
            note=s.get('note') or f"{s['file']}, p.{s['page']}"
            if note not in notes:
                notes.append(note)
            if values and c['total']==min(values):
                highlight.update(range(len(row),len(row)+5))
            row+=[c['display']+f' [{notes.index(note)+1}]'+(' NOT identical' if c.get('override') else ''),
                  amount(c['price']['paise'])+' '+c['price']['basis'] if c['net'] is not None else c['price']['type'],
                  amount(c['bps']),amount(c['net']) if c['net'] is not None else '—',
                  amount(c['total']) if c['total'] is not None else 'Excluded']
        yield row,highlight
    summary=['Excl GST','INR','']
    for m in makes:
        vals=[c['total'] for l in job['lines'] for c in l['cells'] if c['make']==m and c['total'] is not None]
        summary+=['Incomplete' if len(vals)<len(job['lines']) else '','','','',amount(sum(vals)) if vals else '—']
    yield summary,set()
    for i,n in enumerate(notes):
        yield [f'[{i+1}] '+n],set()


def export(job):
    rows=list(grid(job))
    title=job['voltage']+(' panel BOQ' if len(job['makes'])==1 else ' panel comparison')
    if job['format']=='xlsx':
        book=Workbook()
        sheet=book.active
        sheet.title=title
        sheet.freeze_panes='D2'
        for i,(row,marks) in enumerate(rows,1):
            for j,v in enumerate(row):
                cell=sheet.cell(i,j+1,v)
                if isinstance(v,str):
                    cell.data_type='s'
                sheet.column_dimensions[cell.column_letter].width=24
                if j in marks:
                    cell.fill=PatternFill('solid',fgColor='BBF7D0')
        out=BytesIO()
        book.save(out)
        return out.getvalue()
    html='<style>body{font:12px sans-serif}table{border-collapse:collapse;width:100%}td{white-space:nowrap;padding:6px;border:1px solid #ddd}thead{background:#dbeafe}tr{break-inside:avoid}.best{background:#bbf7d0}</style><h2>'+escape(title)+'</h2><table><thead>'
    for i,(row,marks) in enumerate(rows):
        html+='<tr>'+''.join('<td colspan="%d" class="%s">%s</td>'%(len(rows[0][0]) if len(row)==1 else 1,'best' if j in marks else '',escape(str(v))) for j,v in enumerate(row))+'</tr>'
        if not i:
            html+='</thead><tbody>'
    with sync_playwright() as pw:
        browser=pw.chromium.launch()
        page=browser.new_page()
        page.set_content(html+'</tbody></table>')
        return page.pdf(width=f'{400+550*len(job["makes"])}px',height='1100px',print_background=True)
