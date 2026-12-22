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
    for make in ['Siemens','ABB']:
        ui.locator('section:visible select').first.select_option(label=make)
        ui.get_by_placeholder('Series, e.g. Installation').fill('Integration '+make)
        ui.locator('input[type=file]').set_input_files(book(folder,make))
        expect(ui.get_by_text(make+'.pdf',exact=False).first).to_be_visible(timeout=180000)
        click('Confirm page')
        expect(ui.get_by_text('Page 2 · 1 candidates')).to_be_visible()
        expect(ui.locator('.reviewRows fieldset')).to_have_count(1)
        expect(ui.get_by_label('Paise')).to_have_value('73200' if make=='Siemens' else '503000')
        page.screenshot(path=make+'-review.png',full_page=True)
        click('Confirm page')
        expect(ui.get_by_text('2/2 checked',exact=False)).to_be_visible()
        click('View diff')
        click('Publish')
        expect(ui.get_by_role('button',name=make+' · Integration '+make+' · published')).to_be_visible()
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
    click('PDF')
    link=ui.get_by_text('Open export')
    expect(link).to_be_visible(timeout=150000)
    response=page.request.get(link.get_attribute('href'))
    assert response.ok
    pdf=fitz.open(stream=response.body(),filetype='pdf')
    text=''.join(p.get_text() for p in pdf)
    assert all(v in text for v in ['5SL61017RC','732.00','1SBE111111R0120','5030.00','NOT identical'])


if __name__=='__main__':
    assert os.environ.get('ISOLATED_TEST_PLANT')=='yes'
    with sync_playwright() as pw, TemporaryDirectory() as folder:
        browser=pw.chromium.launch()
        exercise(browser.new_page(storage_state=os.environ['ADMIN_STORAGE_STATE']),folder)
