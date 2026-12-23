"""Playwright smoke test. Requires an isolated, empty test plant with an admin session."""
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import fitz
from playwright.sync_api import sync_playwright,expect


def book(folder,make):
    pdf=fitz.open()
    page=pdf.new_page()
    page.insert_text((50,70),'Price List w.e.f. 5th November 2026' if make=='Siemens' else 'WITH EFFECT FROM 11TH MAY 2026')
    page=pdf.new_page()
    if make=='Siemens':
        page.insert_text((50,70),'5SL6, with C characteristics 7500A')
        page.insert_text((440,150),'Unit MRP')
        fields=[(60,'1P,'),(276,'1'),(367,'5SL61017RC'),(455,'732.-'),(508,'1/12')]
    else:
        page.insert_text((240,150),'L.P.')
        fields=[(105,'ESB16-20N-01'),(170,'1SBE111111R0120'),(250,'5,030')]
    for x,value in fields:
        page.insert_text((x,190),value,fontsize=8)
    path=Path(folder)/(make+'.pdf')
    pdf.save(path)
    return path


def exercise(page,folder):
    page.goto(os.environ['COSTING_TEST_URL'])
    ui=page.locator('.priceDesk')
    def click(name):
        ui.get_by_role('button',name=name,exact=True).click()
    click('Price lists')
    makes = ['Siemens', 'ABB']
    ui.locator('input[type=file]').set_input_files([book(folder, make) for make in makes])
    for i, make in enumerate(makes):
        form = ui.locator('.plFile').nth(i)
        form.get_by_label('Make').fill(make)
        form.get_by_label('Price-list name').fill('Integration '+make)
        form.get_by_label('Effective date').fill('2026-11-05' if not i else '2026-05-11')
    # An unavailable service stops the whole batch before upload. Inputs survive retry.
    page.route('**/pricing/readiness',lambda route:route.fulfill(status=503,json={'error':{'message':'Worker offline'}}),times=1)
    click('Upload and read (2)')
    expect(ui.get_by_text('Worker offline',exact=True)).to_have_count(1)
    expect(ui.locator('.plFile')).to_have_count(2)
    click('Upload and read (2)')
    for make in makes:
        label = 'Review '+make+' Integration '+make
        expect(ui.get_by_role('button', name=label)).to_be_visible(timeout=180000)
        click(label)
        expect(ui.get_by_role('button', name='View changes')).to_be_disabled()
        expect(ui.get_by_role('button', name='Confirm empty page')).to_be_disabled()
        ui.get_by_label('I checked that this page').check()
        click('Confirm empty page')
        expect(ui.get_by_text('Page 2 · 1 row', exact=True)).to_be_visible(timeout=20000)
        expect(ui.locator('.plRow')).to_have_count(1)
        expect(ui.get_by_label('Price (₹)')).to_have_value('732.00' if make=='Siemens' else '5030.00')
        expect(ui.locator('.paper mark')).to_be_visible()
        category = ui.get_by_label('Category')
        original = category.input_value()
        category.fill('Undo example')
        click('Undo')
        expect(category).to_have_value(original)
        page.screenshot(path=make+'-review.png',full_page=True)
        ui.get_by_label('I verified the rows').check()
        click('Approve page')
        expect(ui.get_by_text('2/2 checked',exact=False)).to_be_visible(timeout=20000)
        click('View changes')
        click('Publish approved items')
        expect(ui.locator('.plBook').filter(has_text=make).get_by_text('Published')).to_be_visible(timeout=20000)
    click('Builder')
    def tick(code):
        ui.get_by_placeholder('Search catalogue',exact=False).fill(code)
        ui.locator('.virtual label').filter(has_text=code).locator('input').click()
    tick('5SL61017RC')
    click('+ Compare make')
    page.once('dialog',lambda d:d.accept())
    tick('1SBE111111R0120')
    expect(ui.locator('footer')).to_contain_text('732.00')
    expect(ui.locator('footer')).to_contain_text('5,030.00')
    page.screenshot(path='comparison.png',full_page=True)
    ui.get_by_label('Qty',exact=True).fill('2')
    ui.get_by_label('Discount %',exact=True).first.fill('10')
    expect(ui.locator('footer')).to_contain_text('1,317.60')
    expect(ui.locator('footer')).to_contain_text('10,060.00')
    click('PDF')
    link=ui.get_by_text('Open export')
    expect(link).to_be_visible(timeout=150000)
    response=page.request.get(link.get_attribute('href'))
    assert response.ok
    pdf=fitz.open(stream=response.body(),filetype='pdf')
    text=''.join(p.get_text() for p in pdf)
    text=' '.join(text.split())
    assert all(v in text for v in ['5SL61017RC','732.00','1SBE111111R0120','5030.00','NOT identical',
                                   '658.80','1317.60','10060.00','Siemens.pdf, p.2','ABB.pdf, p.2']), text
    ui.locator('footer select').select_option('Siemens')
    expect(link).to_have_count(0)
    click('PDF')
    expect(link).to_be_visible(timeout=150000)
    boq=page.request.get(link.get_attribute('href'))
    assert boq.ok
    with fitz.open(stream=boq.body(),filetype='pdf') as doc:
        body=' '.join(p.get_text() for p in doc)
        assert '1317.60' in body and '5SL61017RC' in body and '1SBE111111R0120' not in body,body
    ui.locator('footer select').select_option('')
    expect(link).to_have_count(0)
    click('Excel')
    expect(link).to_be_visible(timeout=150000)
    from io import BytesIO
    from openpyxl import load_workbook
    workbook=load_workbook(BytesIO(page.request.get(link.get_attribute('href')).body()))
    sheet=workbook.active
    assert sheet['H3'].value=='1317.60' and sheet['M3'].value=='10060.00'
    assert sheet['H2'].fill.fgColor.rgb.endswith('BBF7D0')
    assert not sheet['M2'].fill.patternType


if __name__=='__main__':
    assert os.environ.get('ISOLATED_TEST_PLANT')=='yes'
    with sync_playwright() as pw, TemporaryDirectory() as folder:
        browser=pw.chromium.launch()
        exercise(browser.new_page(storage_state=os.environ['ADMIN_STORAGE_STATE']),folder)
