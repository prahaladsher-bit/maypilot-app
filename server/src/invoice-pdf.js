const clean = value => String(value ?? '').normalize('NFKD').replace(/[^\x20-\x7E]/g,'?').replace(/[\\()]/g,'\\$&');
export function renderInvoicePdf(invoice) {
 const d=invoice.invoice_details||{};
 const lines=[
  'MAYPILOT TAX INVOICE',
  '',
  'Invoice No: '+invoice.invoice_number,
  'Invoice Date: '+(invoice.issued_at?new Date(invoice.issued_at).toISOString().slice(0,10):''),
  'Status: '+invoice.status,
  '',
  'SUPPLIER',
  d.seller_name||'MAYPILOT',
  d.seller_address||'Seller address not configured',
  'GSTIN: '+(d.seller_gstin||'Not configured'),
  'Email: '+(d.seller_email||'Not configured'),
  '',
  'BILL TO',
  d.buyer_name||'Customer',
  d.buyer_address||'Billing address not provided',
  'GSTIN: '+(d.buyer_gstin||'Unregistered / not provided'),
  'Place of Supply: '+(d.place_of_supply||'Not provided'),
  '',
  'Description: '+(d.description||'SaaS subscription'),
  'Currency: '+invoice.currency,
  'Taxable Value: '+(Number(invoice.subtotal_minor)/100).toFixed(2),
  'CGST: '+(Number(d.cgst_minor||0)/100).toFixed(2),
  'SGST: '+(Number(d.sgst_minor||0)/100).toFixed(2),
  'IGST: '+(Number(d.igst_minor||0)/100).toFixed(2),
  'GST Total: '+(Number(invoice.tax_minor)/100).toFixed(2),
  'Grand Total: '+(Number(invoice.total_minor)/100).toFixed(2),
  '',
  'This is a computer-generated invoice.',
  'Tax treatment is based on the supplier GST configuration and customer billing profile recorded at issue time.'
 ];
 const commands=['BT','/F1 11 Tf','50 790 Td','14 TL'];
 lines.forEach((line,i)=>{if(i)commands.push('T*');commands.push('('+clean(line)+') Tj');});
 commands.push('ET');
 const stream=commands.join('\n');
 const objects=[
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  '<< /Length '+Buffer.byteLength(stream,'latin1')+' >>\nstream\n'+stream+'\nendstream'
 ];
 let pdf='%PDF-1.4\n', offsets=[0];
 objects.forEach((obj,i)=>{offsets.push(Buffer.byteLength(pdf,'latin1'));pdf+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';});
 const xref=Buffer.byteLength(pdf,'latin1');
 pdf+='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
 for(let i=1;i<offsets.length;i++)pdf+=String(offsets[i]).padStart(10,'0')+' 00000 n \n';
 pdf+='trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF';
 return Buffer.from(pdf,'latin1');
}
