/* ===================== Doc's Diesel tab (site 1.7.12) =====================
   Stock and sales for the Doc's Diesel dealer line (Ram 6.7L Cummins filters
   and fluids). Front end only: it calls server functions the site already
   has (postTransaction, addAccount, poGetData, getLedgerFull), so no Apps
   Script change or new deployment is needed.

   Every stock movement is one balanced ledger entry, and the stock count is
   read back from the Notes on those entries. A note looks like
     DD RCV CJ-2026-005 | D3705 x2 @14.91 (Cabin air filter); DGF410 x4 @31.15
   kinds: RCV (stocked from a PO)   DR Doc's Diesel Inventory / CR Cost of Goods Sold
          SALE (the sale itself)    DR Accounts Receivable or a money account / CR Doc's Diesel Sales
          COST (cost of that sale)  DR Cost of Goods Sold / CR Doc's Diesel Inventory
          ADJ  (personal use, damaged or lost)  DR the chosen account / CR Doc's Diesel Inventory
          GIVE (given away free)   DR Advertising and Promotion / CR Doc's Diesel Inventory, always (per the CPA);
                                   ref = the sale it went out with, for reference only, or promo
          KEEP (PO line not for resale, personal use) DR distributions / CR Cost of Goods Sold
   The DOCS DIESEL vendor rule stays on Cost of Goods Sold, so a card purchase
   imports there and stocking it moves the resale part into inventory.
   Plain ES5, loaded before app.js so VIEWS can name vDocs. */

var DD = { panel:null, msg:null, err:null, busy:false, po:null, poErr:null, recv:null, sell:null, adj:null, row:null };
var DD_PAY = ['Venmo','Cash','Not paid yet'];
var DD_INV = "Doc's Diesel Inventory", DD_SALES = "Doc's Diesel Sales", DD_PROMO = "Advertising and Promotion";
var DD_NEW_ACCTS = [
  { code:'1310', name:DD_INV,   type:'Asset',  normal:'Debit',  stmt:'Balance Sheet',    desc:"Doc's Diesel filters and fluids on hand for resale" },
  { code:'4400', name:DD_SALES, type:'Income', normal:'Credit', stmt:'Income Statement', desc:"Sales of Doc's Diesel products" },
  { code:'5024', name:DD_PROMO, type:'Expense', normal:'Debit', stmt:'Income Statement', desc:"Free items handed out to promote the business" }
];
/* Known parts. list = Doc's price for ONE single (pack price / pack size).
   sell = your price for one, from your Ram Cummins Parts For Sale flyer (Dec 2026). */
var DD_CAT = {
  'D3705':               { d:'Cabin air filter, Ram 6.7L/3.0L Cummins 2010-2026',      list:16.39,  pack:1, sell:18 },
  'DGF410':              { d:'Fuel/water separator, Ram 6.7L Cummins 2013-2018',       list:32.79,  pack:1, sell:38 },
  'DGF430':              { d:'Fuel/water separator, Ram 6.7L/3.0L Cummins 2019-2024',  list:34.43,  pack:1, sell:38 },
  'D804418':             { d:'CCV filter, Ram 6.7L Cummins 2007.5-2024',               list:67.99,  pack:1, sell:80 },
  'DPA6314-6':           { d:'Engine air filter, Ram 6.7L Cummins 2007-2027',          list:26.51,  pack:6, sell:30 },
  'D5335-12':            { d:'Oil filter, Ram 6.7L/5.9L Cummins 1989-2024',            list:11.68,  pack:12, sell:13 },
  'DOCSC247TREAT16OZ-2': { d:'24/7 Diesel Treatment + Cetane Boost 16 oz',             list:18.45,  pack:2, sell:22 },
  'DDWRENCH12':          { d:'Adjustable oil filter wrench',                           list:13.59,  pack:1 },
  'DDAIRFRESHVAN':       { d:'Air freshener',                                          list:3.39,   pack:1 },
  'HOL26DEERCAMPFORLG':  { d:'Deer Camp hoodie, L',                                    list:40.99,  pack:1 },
  'HOL26DEERCAMPBLKLG':  { d:'Deer Camp hoodie, black, L',                             list:40.99,  pack:1 }
};

function ddR2(n){ return Math.round((Number(n)||0)*100)/100; }
function ddToday(){ var d=new Date(); return d.getFullYear()+'-'+('0'+(d.getMonth()+1)).slice(-2)+'-'+('0'+d.getDate()).slice(-2); }
function ddISO(s){ var t=String(s==null?'':s).trim(); if(/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0,10); var p=t.split('/'); if(p.length!==3) return ''; return p[2].slice(0,4)+'-'+('0'+p[0]).slice(-2)+'-'+('0'+p[1]).slice(-2); }
function ddPretty(iso){ var p=String(iso||'').split('-'); return p.length===3?(Number(p[1])+'/'+Number(p[2])+'/'+p[0]):(iso||''); }
function ddClean(s){ return String(s==null?'':s).replace(/[;|()]/g,' ').replace(/\s+/g,' ').trim(); }
function ddSku(s){ return String(s==null?'':s).replace(/[\s;|()@]/g,'').toUpperCase(); }
function ddDesc(sku, fallback){ var c=DD_CAT[sku]; return c?c.d:(fallback||''); }
function ddPackFromDesc(desc){ var m=/\((\d+)\s*-?\s*pack\)/i.exec(desc||'') || /\/\s*(\d+)\s*$/.exec(desc||''); return m?parseInt(m[1],10):1; }

function ddAcct(code){
  var A=(typeof DATA!=='undefined'&&DATA&&DATA.accounts)||[];
  for(var i=0;i<A.length;i++) if(!A[i].archived && String(Number(A[i].code))===String(Number(code))) return A[i];
  return null;
}
function ddAcctNamed(name){
  var A=(typeof DATA!=='undefined'&&DATA&&DATA.accounts)||[];
  for(var i=0;i<A.length;i++) if(!A[i].archived && A[i].name===name) return A[i];
  return null;
}
/* the account's own code if free, else the next free code after it */
function ddFreeCode(code){ var c=Number(code); while(ddAcct(String(c))) c++; return String(c); }
function ddMissingAccts(){ var out=[]; for(var i=0;i<DD_NEW_ACCTS.length;i++) if(!ddAcctNamed(DD_NEW_ACCTS[i].name)) out.push(DD_NEW_ACCTS[i]); return out; }

/* ---- notes: build and read ---- */
function ddNote(kind, ref, lines){
  var parts=[];
  for(var i=0;i<lines.length;i++){ var l=lines[i];
    parts.push(ddSku(l.sku)+' x'+l.qty+' @'+ddR2(l.each).toFixed(2)+(l.desc&&!DD_CAT[ddSku(l.sku)]?' ('+ddClean(l.desc)+')':'')); }
  return 'DD '+kind+(ref?' '+ddClean(ref):'')+' | '+parts.join('; ');
}
function ddParse(notes){
  var m=/^\s*DD (RCV|SALE|COST|ADJ|KEEP|GIVE)\b([^|]*)\|(.*)$/.exec(String(notes==null?'':notes));
  if(!m) return null;
  var out={kind:m[1], ref:m[2].replace(/^\s+|\s+$/g,''), lines:[]}, bits=m[3].split(';');
  for(var i=0;i<bits.length;i++){
    var b=/^\s*(\S+) x(\d+(?:\.\d+)?) @(-?\d+(?:\.\d+)?)(?: \(([^)]*)\))?\s*$/.exec(bits[i]);
    if(b) out.lines.push({sku:b[1], qty:Number(b[2]), each:Number(b[3]), desc:b[4]||''});
    else if(bits[i].replace(/\s/g,'')) console.error("Doc's Diesel: could not read a line in a ledger note", bits[i]);
  }
  return out;
}

/* ---- everything the tab shows, worked out from the ledger ---- */
function ddState(){
  var L=LEDGER_CACHE||[], st={stock:{}, sales:{}, costs:{}, free:{}, moves:[], stocked:{}, lastPrice:{}, invBal:0, otherInv:0};
  for(var i=0;i<L.length;i++){
    var r=L[i], dr=Number(r.debit)||0, cr=Number(r.credit)||0, p=ddParse(r.notes), iso=ddISO(r.date);
    if(r.account===DD_INV){ st.invBal+=dr-cr; if(!p) st.otherInv+=dr-cr; }
    if(!p) continue;
    if((p.kind==='RCV'||p.kind==='KEEP') && p.ref) st.stocked[p.ref]=true;
    if(r.account===DD_INV){
      var sign=(dr>0)?1:-1;
      for(var k=0;k<p.lines.length;k++){ var l=p.lines[k], s=st.stock[l.sku]||(st.stock[l.sku]={qty:0,value:0,desc:''});
        s.qty+=sign*l.qty; s.value+=sign*l.qty*l.each; if(l.desc) s.desc=l.desc; }
      if(p.kind==='COST') st.costs[p.ref]=(st.costs[p.ref]||0)+cr;
      else { if(p.kind==='GIVE' && p.ref && p.ref!=='promo'){ st.free[p.ref]=(st.free[p.ref]||[]).concat(p.lines); }
        st.moves.push({date:iso, kind:p.kind, ref:p.ref, lines:p.lines, amount:dr||cr, txn:r.txnId, desc:r.desc||''}); }
    }
    if(r.account===DD_SALES && p.kind==='SALE'){
      var sk=p.ref||r.txnId;
      var dw=String(r.desc||'').replace(/^Doc's Diesel sale\s*[-–—]?\s*/,''), pm=/\s*·\s*paid by (.*)$/.exec(dw);
      st.sales[sk]={date:iso, id:sk, who:pm?dw.slice(0,pm.index):dw, pay:pm?pm[1]:'', lines:p.lines, amount:cr-dr, txn:r.txnId};
      for(var q=0;q<p.lines.length;q++){ var lp=st.lastPrice[p.lines[q].sku]; if(!lp || iso>=lp.date) st.lastPrice[p.lines[q].sku]={date:iso, price:p.lines[q].each}; }
    }
  }
  return st;
}
function ddAvg(s){ return s && s.qty>0 ? s.value/s.qty : 0; }
function ddSalesList(st){ var a=[]; for(var k in st.sales) a.push(st.sales[k]); a.sort(function(x,y){ return x.date<y.date?1:x.date>y.date?-1:0; }); return a; }
/* Venmo's fee on a Venmo sale, at the Standard rate the Venmo Fee calculator uses. Cash and not-paid-yet sales have none.
   It only lowers the margin shown here; it posts nothing. */
function ddFee(pay, amt){ if(!/venmo/i.test(String(pay||'')) || !(amt>0)) return 0; var f=(typeof VM_FEES!=='undefined'&&VM_FEES&&VM_FEES.standard)||{pct:0.019, flat:0.10}; return ddR2(amt*f.pct+f.flat); }
function ddSell(sku){ var c=DD_CAT[sku]; return c?(c.sell!=null?c.sell:c.list):''; }
function ddPrice(st, sku){ var c=DD_CAT[sku]; if(c&&c.sell!=null) return c.sell; var lp=st.lastPrice[sku]; if(lp) return lp.price; return c?c.list:''; }

/* ---- view ---- */
function vDocs(){
  return topbar("Doc's Diesel",'Stock on hand and sales for the Doc’s Diesel line · every movement posts to your ledger','live · from your ledger')
    +'<div id="dd-flash"></div><div id="dd-wrap"><div class="miniload"><div class="spin"></div>Loading stock and sales…</div></div>';
}
function loadDocs(){
  var need=2, done=function(){ if(--need===0 && current==='docs') paintDocs(); };
  if(LEDGER_CACHE) done(); else google.script.run
    .withSuccessHandler(function(d){ LEDGER_CACHE=d; done(); })
    .withFailureHandler(function(e){ console.error("Doc's Diesel: getLedgerFull failed", e); var w=$('#dd-wrap'); if(w) w.innerHTML='<div class="hint">Could not load the ledger: '+esc(e.message||e)+'</div>'; })
    .getLedgerFull();
  if(PO_CACHE){ DD.po=PO_CACHE; done(); } else google.script.run
    .withSuccessHandler(function(d){ PO_CACHE=d; DD.po=d; done(); })
    .withFailureHandler(function(e){ console.error("Doc's Diesel: poGetData failed", e); DD.poErr=(e&&e.message)||String(e); done(); })
    .poGetData();
}
function ddNum(n){ return ['zero','one','two','three','four'][n]||String(n); }
function ddAnd(a){ return a.length<3?a.join(' and '):a.slice(0,-1).join(', ')+' and '+a[a.length-1]; }
function ddFlash(){
  var f=$('#dd-flash'); if(!f) return;
  if(DD.err){ f.innerHTML='<div class="flash err">'+esc(DD.err)+'</div>'; DD.err=null; }
  else if(DD.msg){ f.innerHTML='<div class="flash ok">'+esc(DD.msg)+'</div>'; DD.msg=null; }
  else f.innerHTML='';
}
function ddBusy(msg){ var f=$('#dd-flash'); if(f) f.innerHTML='<div class="flash busy">'+esc(msg)+'</div>'; }

function ddDocPOs(st){
  var rows=(DD.po&&DD.po.rows)||[], out=[];
  for(var i=0;i<rows.length;i++){ var p=rows[i];
    if(!/doc'?s\s*diesel/i.test(String(p.vendor||''))) continue;
    if(p.status==='Cancelled') continue;
    out.push({row:p.row, po:p.po, date:p.date, received:p.received, total:p.total, status:p.status, items:ddPOItems(p), stocked:!!st.stocked[p.po]});
  }
  return out;
}
/* Line items, if the server sends them with each PO (array or JSON text). Null when it doesn't. */
function ddPOItems(p){
  var src=p.items!=null?p.items:(p.itemsJson!=null?p.itemsJson:(p.lines!=null?p.lines:null));
  if(src==null||src==='') return null;
  if(typeof src==='string'){ try{ src=JSON.parse(src); }catch(e){ console.error("Doc's Diesel: PO "+p.po+" items are not readable", e); return null; } }
  return (src && src.length!=null) ? src : null;
}

function paintDocs(){
  var w=$('#dd-wrap'); if(!w) return;
  var st=ddState(), miss=ddMissingAccts(), h='';
  if(miss.length){
    var names=[]; for(var m=0;m<miss.length;m++) names.push(miss[m].code+' '+miss[m].name);
    h+='<div class="card pad" style="margin-bottom:16px"><div class="section-title" style="margin:0 0 8px">One-time setup</div>'
      +'<div style="font-size:14px;margin-bottom:12px">This tab posts to '+(miss.length===1?'an account':ddNum(miss.length)+' accounts')+' your Chart of Accounts doesn’t have yet: <b>'+esc(ddAnd(names))+'</b>. Nothing can be stocked, sold or given away until '+(miss.length===1?'it is':'they are')+' added.</div>'
      +'<button class="btn" id="dd-setup">Add '+(miss.length===1?'the account':miss.length===2?'both accounts':'all '+ddNum(miss.length)+' accounts')+'</button></div>';
  }
  /* tiles */
  var units=0, value=0, valueAll=0, skus=[];
  for(var s in st.stock){ var it=st.stock[s]; valueAll+=it.value; if(Math.abs(it.qty)<1e-9) continue; units+=it.qty; value+=it.value; skus.push(s); }
  skus.sort();
  var ym=ddToday().slice(0,7), sold=0, cost=0, sales=ddSalesList(st);
  for(var i=0;i<sales.length;i++) if(sales[i].date.slice(0,7)===ym){ sold+=sales[i].amount; cost+=(st.costs[sales[i].id]||0)+ddFee(sales[i].pay, sales[i].amount); }
  var mon=new Date().toLocaleDateString('en-US',{month:'long'});
  h+='<div class="grid g4" style="margin-bottom:6px">'
    +tile('navy','On hand',String(units),skus.length+' part'+(skus.length===1?'':'s'))
    +tile('navy','Stock value',money(value),'at what you paid')
    +tile('ok','Sales in '+mon,money(sold),'')
    +tile(sold-cost<0?'red':'ok','Margin in '+mon,money(sold-cost),sold?Math.round((sold-cost)/sold*100)+'% of sales':'')
    +'</div>';
  /* actions */
  var off=miss.length?' disabled':'';
  h+='<div style="display:flex;gap:10px;flex-wrap:wrap;margin:14px 0">'
    +'<button class="btn'+(DD.panel==='recv'?' gold':'')+'" id="dd-b-recv"'+off+'>Stock from a PO</button>'
    +'<button class="btn'+(DD.panel==='adj'?' gold':' ghost')+'" id="dd-b-adj"'+off+'>Adjust stock</button></div>';
  if(DD.panel==='recv') h+=ddRecvPanel(st);
  if(DD.panel==='adj')  h+=ddAdjPanel(st);
  /* stock table */
  h+='<div class="section-title">Stock on hand</div><div class="card scroll"><table class="tb"><thead><tr><th>Part</th><th>Description</th><th class="num">On hand</th><th class="num">Cost each</th><th class="num">Your price each</th><th class="num">Value</th><th></th></tr></thead><tbody>';
  if(!skus.length) h+='<tr><td colspan="7" style="text-align:center;padding:20px;color:var(--muted)">Nothing stocked yet. Use <b>Stock from a PO</b> to bring in an order.</td></tr>';
  for(var j=0;j<skus.length;j++){ var k=skus[j], x=st.stock[k], c=DD_CAT[k];
    h+='<tr><td style="font-weight:700;white-space:nowrap">'+esc(k)+'</td><td>'+esc(ddDesc(k,x.desc))+'</td><td class="num"'+(x.qty<0?' style="color:#a83c2a;font-weight:700"':'')+'>'+x.qty+'</td><td class="num">'+money(ddAvg(x))+'</td><td class="num">'+(c?money(ddSell(k)):'')+'</td><td class="num">'+money(x.value)+'</td>'
      +'<td style="white-space:nowrap">'+(x.qty>0&&!miss.length?'<button class="btn sm'+(DD.row&&DD.row.sku===k&&DD.row.mode==='sold'?' gold':'')+' dd-q" data-sku="'+esc(k)+'" data-mode="sold">Sold</button> <button class="btn sm'+(DD.row&&DD.row.sku===k&&DD.row.mode==='truck'?' gold':' ghost')+' dd-q" data-sku="'+esc(k)+'" data-mode="truck">Personal Use</button> <button class="btn sm'+(DD.row&&DD.row.sku===k&&DD.row.mode==='give'?' gold':' ghost')+' dd-q" data-sku="'+esc(k)+'" data-mode="give">Marketing</button>':'')+'</td></tr>';
    if(DD.row&&DD.row.sku===k) h+='<tr><td colspan="7" style="background:#fafbfc">'+ddQuickPanel(st)+'</td></tr>'; }
  h+='</tbody></table></div>';
  var diff=ddR2(st.invBal-valueAll);
  h+='<div class="hint" style="margin:8px 4px 0">'+(Math.abs(diff)<0.01
      ? '✓ The '+esc(DD_INV)+' balance in your ledger ('+money(st.invBal)+') matches the stock value.'
      : '<span style="color:#a83c2a">The '+esc(DD_INV)+' balance in your ledger is '+money(st.invBal)+', which is '+money(Math.abs(diff))+' '+(diff>0?'more':'less')+' than the stock value. Something posted to that account outside this tab.</span>')+'</div>';
  /* sales */
  h+='<div class="section-title">Sales</div><div class="card scroll"><table class="tb"><thead><tr><th>Date</th><th>Sold to</th><th>Items</th><th>Paid by</th><th class="num">Amount</th><th class="num">Margin</th></tr></thead><tbody>';
  if(!sales.length) h+='<tr><td colspan="6" style="text-align:center;padding:20px;color:var(--muted)">No sales recorded yet.</td></tr>';
  for(var n=0;n<sales.length&&n<50;n++){ var sa=sales[n], items=[];
    for(var q=0;q<sa.lines.length;q++) items.push(sa.lines[q].qty+' × '+sa.lines[q].sku);
    var fr=st.free[sa.id]||[]; for(var q2=0;q2<fr.length;q2++) items.push(fr[q2].qty+' × '+fr[q2].sku+' free');
    var cg=st.costs[sa.id];
    h+='<tr><td style="white-space:nowrap">'+esc(ddPretty(sa.date))+'</td><td>'+esc(sa.who||'—')+'</td><td>'+esc(items.join(', '))+'</td><td>'+esc(sa.pay||'')+'</td><td class="num">'+money(sa.amount)+'</td><td class="num">'+(cg!=null?money(sa.amount-cg-ddFee(sa.pay, sa.amount)):'')+'</td></tr>'; }
  h+='</tbody></table></div>';
  /* stock movements */
  if(st.moves.length){
    var mv=st.moves.slice().sort(function(a,b){ return a.date<b.date?1:a.date>b.date?-1:0; }), lab={RCV:'Stocked',ADJ:'Taken out',GIVE:'Given away'};
    h+='<div class="section-title">Stock movements</div><div class="card scroll"><table class="tb"><thead><tr><th>Date</th><th>What</th><th>Items</th><th class="num">At cost</th></tr></thead><tbody>';
    for(var v=0;v<mv.length&&v<30;v++){ var o=mv[v], li=[];
      for(var u=0;u<o.lines.length;u++) li.push(o.lines[u].qty+' × '+o.lines[u].sku);
      h+='<tr><td style="white-space:nowrap">'+esc(ddPretty(o.date))+'</td><td>'+esc((lab[o.kind]||o.kind)+(o.ref?' · '+(o.kind==='ADJ'?o.ref.replace(/-/g,' '):o.kind==='GIVE'?(o.ref==='promo'?'promotion':'with sale '+o.ref):o.ref):''))+'</td><td>'+esc(li.join(', '))+'</td><td class="num">'+money(o.amount)+'</td></tr>'; }
    h+='</tbody></table></div>';
  }
  h+='<div class="hint" style="margin:14px 4px 0">To undo a sale or a stock change, delete its entries in the General Ledger. A sale is two entries that share the same Reference #, plus any giveaway noted with it.</div>';
  w.innerHTML=h; ddFlash(); wireDocs();
}

/* ---- Stock from a PO ---- */
function ddRecvPanel(st){
  var pos=ddDocPOs(st), R=DD.recv;
  var h='<div class="card pad" style="margin-bottom:16px"><div class="section-title" style="margin:0 0 12px">Stock from a Doc’s Diesel PO</div>';
  if(DD.poErr) h+='<div class="flash err">Could not load purchase orders: '+esc(DD.poErr)+'</div>';
  var opts='<option value="">Pick a PO…</option>';
  for(var i=0;i<pos.length;i++){ var p=pos[i];
    opts+='<option value="'+p.row+'"'+(R&&R.row===p.row?' selected':'')+(p.stocked?' disabled':'')+'>'+esc(p.po+' · '+(p.total!=null?money(p.total):'')+' · '+(p.stocked?'already stocked':(p.status||'')))+'</option>'; }
  h+='<div class="form-row"><div><label>Purchase order</label><select id="dd-r-po">'+opts+'</select>'
    +'<div class="hint">'+(pos.length?'Doc’s Diesel POs from your PO book. One already stocked can’t be picked twice.':'No Doc’s Diesel POs found in the PO book.')+'</div></div>'
    +'<div><label>Date stocked</label><input type="date" id="dd-r-date" value="'+esc(R?R.date:ddToday())+'"></div></div>';
  if(R){
    if(!R.fromPO) h+='<div class="hint" style="margin:-4px 0 10px">This PO’s line items didn’t come through, so type the lines from the invoice. Part numbers you’ve stocked before fill in for you.</div>';
    h+='<datalist id="dd-skus">'; for(var c in DD_CAT) h+='<option value="'+esc(c)+'">'; h+='</datalist>';
    h+='<div class="scroll"><table class="tb" style="font-size:13px"><thead><tr><th style="width:56px">Stock</th><th>Part</th><th>Description</th><th class="num" style="width:64px">Qty</th><th class="num" style="width:90px">Price</th><th class="num" style="width:70px">Singles each</th><th class="num">Cost per single</th><th>If not stocked</th><th></th></tr></thead><tbody>';
    var f=ddRecvFactor(R);
    for(var j=0;j<R.lines.length;j++){ var l=R.lines[j], neg=(Number(l.price)<0);
      var per=(!neg && Number(l.qty)>0 && Number(l.pack)>0)?Number(l.price)*f/Number(l.pack):0;
      h+='<tr data-ddr="'+j+'">'
        +'<td>'+(neg?'':'<input type="checkbox" class="dd-r-on" style="width:auto"'+(l.on?' checked':'')+'>')+'</td>'
        +'<td><input class="dd-r-sku" list="dd-skus" value="'+esc(l.sku)+'" style="min-width:120px"></td>'
        +'<td><input class="dd-r-desc" value="'+esc(l.desc)+'"></td>'
        +'<td><input class="dd-r-qty" type="number" min="0" step="1" value="'+esc(l.qty)+'"></td>'
        +'<td><input class="dd-r-price" type="number" step="0.01" value="'+esc(l.price)+'"></td>'
        +'<td>'+(neg?'':'<input class="dd-r-pack" type="number" min="1" step="1" value="'+esc(l.pack)+'">')+'</td>'
        +'<td class="num">'+(neg?'<span class="hint">discount, spread over the lines</span>':money(per))+'</td>'
        +'<td>'+(neg||l.on?'':'<select class="dd-r-keep" style="width:auto"><option value="biz"'+(l.keep!=='joel'&&l.keep!=='cale'?' selected':'')+'>Leave as a business cost</option><option value="joel"'+(l.keep==='joel'?' selected':'')+'>Joel – personal use</option><option value="cale"'+(l.keep==='cale'?' selected':'')+'>Cale – personal use</option></select>')+'</td>'
        +'<td><button class="btn sm ghost dd-r-rm" type="button" title="Remove line">×</button></td></tr>'; }
    h+='</tbody></table></div><div style="margin:8px 0 14px"><button class="btn sm ghost" id="dd-r-add" type="button">+ Add line</button></div>';
    var sum=ddRecvSums(R);
    h+='<div class="preview"><div class="ln"><span>'+esc(DD_INV)+'</span><span class="dr">Debit '+money(sum.stock)+'</span></div><div class="ln"><span>Cost of Goods Sold</span><span class="cr">Credit '+money(sum.stock)+'</span></div>'
      +(sum.joel?'<div class="ln"><span>Joel Brashear – Distributions</span><span class="dr">Debit '+money(sum.joel)+'</span></div><div class="ln"><span>Cost of Goods Sold</span><span class="cr">Credit '+money(sum.joel)+'</span></div>':'')
      +(sum.cale?'<div class="ln"><span>Cale Newman – Distributions</span><span class="dr">Debit '+money(sum.cale)+'</span></div><div class="ln"><span>Cost of Goods Sold</span><span class="cr">Credit '+money(sum.cale)+'</span></div>':'')
      +'</div><div class="hint" style="margin-top:8px">Order total after the discount: '+money(sum.total)+'. Stocked for resale: '+money(sum.stock)+'. The card charge itself imports to Cost of Goods Sold through your DOCS DIESEL vendor rule; this moves the resale part into inventory.</div>';
    h+='<div style="margin-top:14px;display:flex;gap:10px"><button class="btn" id="dd-r-post"'+(sum.stock>0||sum.joel||sum.cale?'':' disabled')+'>Stock it</button><button class="btn ghost" id="dd-close" type="button">Close</button></div>';
  } else h+='<div style="margin-top:6px"><button class="btn ghost" id="dd-close" type="button">Close</button></div>';
  return h+'</div>';
}
function ddRecvFactor(R){
  var pos=0, all=0;
  for(var i=0;i<R.lines.length;i++){ var a=(Number(R.lines[i].qty)||0)*(Number(R.lines[i].price)||0); all+=a; if(a>0) pos+=a; }
  return pos>0 ? all/pos : 1;
}
function ddRecvSums(R){
  var f=ddRecvFactor(R), o={stock:0, joel:0, cale:0, total:0};
  for(var i=0;i<R.lines.length;i++){ var l=R.lines[i], a=(Number(l.qty)||0)*(Number(l.price)||0);
    o.total+=a; if(a<=0) continue;
    var c=ddR2(a*f);
    if(l.on) o.stock+=ddStockLine(l,f).cost; else if(l.keep==='joel') o.joel+=c; else if(l.keep==='cale') o.cale+=c; }
  o.stock=ddR2(o.stock); o.joel=ddR2(o.joel); o.cale=ddR2(o.cale); o.total=ddR2(o.total);
  return o;
}
/* singles and cost for one stocked line; cost is singles x rounded cost each, so the note and the entry agree to the cent */
function ddStockLine(l,f){
  var singles=(Number(l.qty)||0)*(Number(l.pack)||1), each=ddR2((Number(l.price)||0)*f/(Number(l.pack)||1));
  return {sku:ddSku(l.sku), qty:singles, each:each, desc:l.desc, cost:ddR2(singles*each)};
}
function ddRecvStart(row){
  var pos=ddDocPOs(ddState()), p=null;
  for(var i=0;i<pos.length;i++) if(pos[i].row===row) p=pos[i];
  if(!p){ DD.recv=null; return; }
  var R={row:p.row, po:p.po, date:ddISO(p.received)||ddToday(), lines:[], fromPO:!!p.items};
  var items=p.items||[];
  for(var j=0;j<items.length;j++){ var it=items[j], sku=ddSku(it.part), price=Number(it.price), desc=String(it.desc||'');
    if(!sku && !(price<0)) continue;
    if(!(price<0) && !(price>0)) continue;   /* $0 lines like a dealer pack carry no cost */
    var cat=DD_CAT[sku];
    R.lines.push({sku:sku, desc:cat?cat.d:desc, qty:it.qty, price:price, pack:cat?cat.pack:ddPackFromDesc(desc), on:!(price<0), keep:'biz'}); }
  if(!R.lines.length) R.lines.push({sku:'',desc:'',qty:'',price:'',pack:1,on:true,keep:'biz'});
  DD.recv=R;
}
function ddRecvPost(){
  var R=DD.recv; if(!R||DD.busy) return;
  var f=ddRecvFactor(R), stock=[], joel=[], cale=[];
  for(var i=0;i<R.lines.length;i++){ var l=R.lines[i], a=(Number(l.qty)||0)*(Number(l.price)||0);
    if(a<=0) continue;
    if(l.on){ if(!ddSku(l.sku)){ DD.err='Every stocked line needs a part number.'; paintDocs(); return; } stock.push(ddStockLine(l,f)); }
    else if(l.keep==='joel'||l.keep==='cale'){ var c=ddR2(a*f); (l.keep==='joel'?joel:cale).push({sku:ddSku(l.sku)||'ITEM', qty:Number(l.qty)||0, each:ddR2(c/(Number(l.qty)||1)), desc:l.desc, cost:c}); } }
  var inv=ddAcctNamed(DD_INV), cogs=ddAcct('5000'), jd=ddAcct('3300'), cd=ddAcct('3200');
  if(!inv||!cogs||(joel.length&&!jd)||(cale.length&&!cd)){ DD.err='An account this needs is missing from your Chart of Accounts (Doc’s Diesel Inventory, Cost of Goods Sold or a Distributions account).'; paintDocs(); return; }
  var jobs=[];
  function tot(a){ var t=0; for(var i=0;i<a.length;i++) t+=a[i].cost; return ddR2(t); }
  if(stock.length) jobs.push({amount:tot(stock), desc:"Doc's Diesel stock – "+R.po, notes:ddNote('RCV',R.po,stock), dr:inv, cr:cogs});
  if(joel.length)  jobs.push({amount:tot(joel),  desc:"Doc's Diesel personal use – "+R.po, notes:ddNote('KEEP',R.po,joel), dr:jd, cr:cogs});
  if(cale.length)  jobs.push({amount:tot(cale),  desc:"Doc's Diesel personal use – "+R.po, notes:ddNote('KEEP',R.po,cale), dr:cd, cr:cogs});
  ddRun(jobs, R.date, R.po, function(ids){ DD.recv=null; DD.panel=null; DD.msg='✓ Stocked '+R.po+' – '+ids.join(', ')+' posted to the ledger.'; });
}

/* ---- Record a sale ---- */
function ddInStock(st){ var a=[]; for(var s in st.stock) if(st.stock[s].qty>0) a.push(s); a.sort(); return a; }
function ddSellPanel(st){
  var S=DD.sell||(DD.sell={date:ddToday(), who:'', into:'ar', lines:[{sku:'',qty:1,price:''}]}), have=ddInStock(st);
  var into='<option value="ar"'+(S.into==='ar'?' selected':'')+'>Not paid yet (Accounts Receivable)</option>', A=(DATA&&DATA.accounts)||[];
  for(var i=0;i<A.length;i++) if(A[i].isMoney&&!A[i].archived) into+='<option value="'+esc(A[i].name)+'"'+(S.into===A[i].name?' selected':'')+'>Paid into '+esc(A[i].name)+'</option>';
  var h='<div class="card pad" style="margin-bottom:16px"><div class="section-title" style="margin:0 0 12px">Record a sale</div>'
    +'<div class="form-row"><div><label>Date</label><input type="date" id="dd-s-date" value="'+esc(S.date)+'"></div>'
    +'<div><label>Sold to</label><input id="dd-s-who" value="'+esc(S.who)+'" placeholder="Optional"></div></div>'
    +'<div style="margin-bottom:12px"><label>Payment</label><select id="dd-s-into">'+into+'</select></div>';
  if(!have.length) return h+'<div class="hint">Nothing is in stock to sell yet.</div><div style="margin-top:12px"><button class="btn ghost" id="dd-close" type="button">Close</button></div></div>';
  h+='<table class="tb" style="font-size:13px"><thead><tr><th>Part</th><th class="num" style="width:70px">Qty</th><th class="num" style="width:110px">Price each</th><th class="num">Line</th><th class="num">Cost</th><th></th></tr></thead><tbody>';
  var tot=0, cost=0, bad='';
  for(var j=0;j<S.lines.length;j++){ var l=S.lines[j], o='<option value="">Pick…</option>';
    for(var k=0;k<have.length;k++) o+='<option value="'+esc(have[k])+'"'+(l.sku===have[k]?' selected':'')+'>'+esc(have[k]+' · '+ddDesc(have[k],st.stock[have[k]].desc)+' ('+st.stock[have[k]].qty+' on hand)')+'</option>';
    var s=st.stock[l.sku], q=Number(l.qty)||0, ln=ddR2(q*(Number(l.price)||0)), lc=ddR2(q*ddR2(ddAvg(s)));
    if(l.sku && s && q>s.qty) bad='You’re selling more '+l.sku+' than you have on hand ('+s.qty+').';
    tot+=ln; if(l.sku) cost+=lc;
    h+='<tr data-dds="'+j+'"><td><select class="dd-s-sku">'+o+'</select></td><td><input class="dd-s-qty" type="number" min="1" step="1" value="'+esc(l.qty)+'"></td><td><input class="dd-s-price" type="number" min="0" step="0.01" value="'+esc(l.price)+'"></td><td class="num">'+money(ln)+'</td><td class="num">'+(l.sku?money(lc):'')+'</td><td><button class="btn sm ghost dd-s-rm" type="button">×</button></td></tr>'; }
  tot=ddR2(tot); cost=ddR2(cost);
  h+='</tbody></table><div style="margin:8px 0 14px"><button class="btn sm ghost" id="dd-s-add" type="button">+ Add item</button></div>';
  var dr=S.into==='ar'?((ddAcct('1200')||{}).name||'Accounts Receivable'):S.into;
  h+='<div class="preview"><div class="ln"><span>'+esc(dr)+'</span><span class="dr">Debit '+money(tot)+'</span></div><div class="ln"><span>'+esc(DD_SALES)+'</span><span class="cr">Credit '+money(tot)+'</span></div>'
    +'<div class="ln"><span>Cost of Goods Sold</span><span class="dr">Debit '+money(cost)+'</span></div><div class="ln"><span>'+esc(DD_INV)+'</span><span class="cr">Credit '+money(cost)+'</span></div></div>'
    +'<div class="hint" style="margin-top:8px">Margin on this sale: '+money(tot-cost)+(tot>0?' ('+Math.round((tot-cost)/tot*100)+'%)':'')+'. Price fills in from your price list, or your last sale of that part, or Doc’s list price.</div>'
    +(bad?'<div class="flash err" style="margin-top:10px">'+esc(bad)+'</div>':'');
  var ok=!bad && tot>0; for(var m=0;m<S.lines.length;m++) if(!S.lines[m].sku||!(Number(S.lines[m].qty)>0)) ok=false;
  return h+'<div style="margin-top:14px;display:flex;gap:10px"><button class="btn" id="dd-s-post"'+(ok?'':' disabled')+'>Record sale</button><button class="btn ghost" id="dd-close" type="button">Close</button></div></div>';
}
function ddSellPost(){
  var S=DD.sell; if(!S||DD.busy) return;
  var st=ddState(), sale=[], cost=[], tot=0, ct=0;
  for(var i=0;i<S.lines.length;i++){ var l=S.lines[i], s=st.stock[l.sku], q=Number(l.qty)||0, p=ddR2(l.price), e=ddR2(ddAvg(s));
    sale.push({sku:l.sku, qty:q, each:p}); cost.push({sku:l.sku, qty:q, each:e}); tot+=q*p; ct+=q*e; }
  var inv=ddAcctNamed(DD_INV), inc=ddAcctNamed(DD_SALES), cogs=ddAcct('5000'), dr=(S.into==='ar')?ddAcct('1200'):ddAcctNamed(S.into);
  if(!inv||!inc||!cogs||!dr){ DD.err='An account this needs is missing from your Chart of Accounts.'; paintDocs(); return; }
  var id='DD-'+S.date.replace(/-/g,'').slice(2)+'-'+Date.now().toString(36).slice(-4).toUpperCase();
  var who=ddClean(S.who), pay=S.pay?' · paid by '+S.pay:'', jobs=[{amount:ddR2(tot), desc:"Doc's Diesel sale"+(who?' – '+who:'')+pay, notes:ddNote('SALE',id,sale), dr:dr, cr:inc}];
  if(ddR2(ct)>0) jobs.push({amount:ddR2(ct), desc:"Doc's Diesel cost of sale"+(who?' – '+who:''), notes:ddNote('COST',id,cost), dr:cogs, cr:inv});
  ddRun(jobs, S.date, id, function(){ DD.sell=null; DD.panel=null; DD.msg='✓ Sale recorded: '+money(tot)+(who?' to '+who:'')+'. Reference '+id+' in the ledger.'; });
}

/* ---- one-tap Sold / Used on my truck, from a stock row ---- */
function ddQuickPanel(st){
  var R=DD.row, s=st.stock[R.sku], q=Number(R.qty)||0, e=ddR2(ddAvg(s)), bad=(s&&q>s.qty)?'That’s more than the '+s.qty+' on hand.':'';
  var h='<div style="padding:6px 2px">';
  if(R.mode==='sold'){
    var po=''; for(var i=0;i<DD_PAY.length;i++) po+='<option'+(R.pay===DD_PAY[i]?' selected':'')+'>'+esc(DD_PAY[i])+'</option>';
    var tot=ddR2(q*(Number(R.price)||0)), fee=ddFee(R.pay, tot);
    h+='<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end">'
      +'<div style="width:70px"><label>Qty</label><input id="dd-q-qty" type="number" min="1" step="1" value="'+esc(R.qty)+'"></div>'
      +'<div style="width:100px"><label>Price each</label><input id="dd-q-price" type="number" min="0" step="0.01" value="'+esc(R.price)+'"></div>'
      +'<div style="width:130px"><label>Paid by</label><select id="dd-q-pay">'+po+'</select></div>'
      +'<div style="width:150px"><label>Sold to</label><input id="dd-q-who" value="'+esc(R.who)+'" placeholder="Optional"></div>'
      +'<div style="width:150px"><label>Date</label><input type="date" id="dd-q-date" value="'+esc(R.date)+'"></div></div>'
      +'<div class="hint" style="margin-top:8px">Sale '+money(tot)+', cost '+money(ddR2(q*e))+(fee?', Venmo fee about '+money(fee):'')+', margin '+money(ddR2(tot-q*e-fee))+'. It waits in Accounts Receivable until the payment comes in with your Venmo or bank import; put that payment in Accounts Receivable so it isn’t counted twice.</div>';
  } else if(R.mode==='give'){
    var sl=ddSalesList(st), lo='<option value="">Not with an order</option>';
    for(var g=0;g<sl.length&&g<20;g++){ var it=[]; for(var g2=0;g2<sl[g].lines.length;g2++) it.push(sl[g].lines[g2].qty+' × '+sl[g].lines[g2].sku);
      lo+='<option value="'+esc(sl[g].id)+'"'+(R.link===sl[g].id?' selected':'')+'>'+esc(ddPretty(sl[g].date)+' · '+(sl[g].who||'no name')+' · '+it.join(', '))+'</option>'; }
    var gc=money(ddR2(q*e));
    h+='<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end">'
      +'<div style="width:70px"><label>Qty</label><input id="dd-q-qty" type="number" min="1" step="1" value="'+esc(R.qty)+'"></div>'
      +'<div style="width:320px"><label>With an order</label><select id="dd-q-link">'+lo+'</select></div>'
      +'<div style="width:150px"><label>Date</label><input type="date" id="dd-q-date" value="'+esc(R.date)+'"></div></div>'
      +'<div class="hint" style="margin-top:8px">'+(R.link
        ? 'Takes it out of stock at what you paid ('+gc+') and counts it as '+esc(DD_PROMO)+'. The order is noted for reference and its margin doesn’t change.'
        : 'Takes it out of stock at what you paid ('+gc+') and counts it as '+esc(DD_PROMO)+'. Pick an order above if it went out with one, for reference.')+'</div>';
  } else {
    h+='<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end">'
      +'<div style="width:70px"><label>Qty</label><input id="dd-q-qty" type="number" min="1" step="1" value="'+esc(R.qty)+'"></div>'
      +'<div style="width:150px"><label>Whose truck</label><select id="dd-q-whose"><option value="joeltruck"'+(R.whose!=='caletruck'?' selected':'')+'>Joel</option><option value="caletruck"'+(R.whose==='caletruck'?' selected':'')+'>Cale</option></select></div>'
      +'<div style="width:150px"><label>Date</label><input type="date" id="dd-q-date" value="'+esc(R.date)+'"></div></div>'
      +'<div class="hint" style="margin-top:8px">Takes it out of stock at what you paid ('+money(ddR2(q*e))+') and counts it as an owner draw on '+(R.whose==='caletruck'?'Cale':'Joel')+'’s distributions, not a sale or a business expense.</div>';
  }
  if(bad) h+='<div class="flash err" style="margin-top:8px">'+esc(bad)+'</div>';
  var ok=q>0&&!bad&&(R.mode!=='sold'||Number(R.price)>0);
  return h+'<div style="margin-top:10px;display:flex;gap:10px"><button class="btn" id="dd-q-post"'+(ok?'':' disabled')+'>'+(R.mode==='sold'?'Record sale':R.mode==='give'?'Record marketing':'Take out of stock')+'</button><button class="btn ghost" id="dd-q-cancel" type="button">Cancel</button></div></div>';
}
function ddQuickPost(){
  var R=DD.row; if(!R||DD.busy) return;
  if(R.mode==='sold'){ DD.sell={date:R.date, who:R.who, into:'ar', pay:R.pay, lines:[{sku:R.sku, qty:R.qty, price:R.price}]}; DD.row=null; ddSellPost(); return; }
  if(R.mode==='give'){ DD.row=null; ddGivePost(R); return; }
  DD.adj={date:R.date, sku:R.sku, qty:R.qty, why:R.whose||'joeltruck'}; DD.row=null; ddAdjPost();
}
function ddGivePost(R){
  var st=ddState(), s=st.stock[R.sku], q=Number(R.qty)||0, e=ddR2(ddAvg(s)), inv=ddAcctNamed(DD_INV), sale=R.link?st.sales[R.link]:null;
  var to=ddAcctNamed(DD_PROMO);
  if(!to||!inv||(R.link&&!sale)){ DD.err=(R.link&&!sale)?'That order is no longer in the ledger.':'An account this needs is missing from your Chart of Accounts.'; paintDocs(); return; }
  var what=sale?'with sale '+R.link+(sale.who?' – '+sale.who:''):'– promotion';
  ddRun([{amount:ddR2(q*e), desc:"Doc's Diesel giveaway "+what, notes:ddNote('GIVE',sale?R.link:'promo',[{sku:R.sku,qty:q,each:e}]), dr:to, cr:inv}], R.date, sale?R.link:'', function(){
    DD.msg='✓ Gave away '+q+' × '+R.sku+(sale?' with that order':'')+', counted as '+DD_PROMO+'.'; });
}

/* ---- Adjust stock ---- */
function ddAdjPanel(st){
  var J=DD.adj||(DD.adj={date:ddToday(), sku:'', qty:1, why:'joel'}), have=ddInStock(st), o='<option value="">Pick…</option>';
  for(var k=0;k<have.length;k++) o+='<option value="'+esc(have[k])+'"'+(J.sku===have[k]?' selected':'')+'>'+esc(have[k]+' ('+st.stock[have[k]].qty+' on hand)')+'</option>';
  var s=st.stock[J.sku], q=Number(J.qty)||0, amt=ddR2(q*ddR2(ddAvg(s))), to=ddAdjAcct(J.why);
  var h='<div class="card pad" style="margin-bottom:16px"><div class="section-title" style="margin:0 0 12px">Adjust stock</div>'
    +'<div class="form-row"><div><label>Part</label><select id="dd-a-sku">'+o+'</select></div><div><label>Qty taken out</label><input id="dd-a-qty" type="number" min="1" step="1" value="'+esc(J.qty)+'"></div></div>'
    +'<div class="form-row"><div><label>Why</label><select id="dd-a-why"><option value="joel"'+(J.why==='joel'?' selected':'')+'>Joel – personal use</option><option value="cale"'+(J.why==='cale'?' selected':'')+'>Cale – personal use</option><option value="loss"'+(J.why==='loss'?' selected':'')+'>Damaged or lost</option></select></div>'
    +'<div><label>Date</label><input type="date" id="dd-a-date" value="'+esc(J.date)+'"></div></div>';
  var bad=(s&&q>s.qty)?'That’s more than the '+s.qty+' on hand.':'';
  if(J.sku) h+='<div class="preview"><div class="ln"><span>'+esc(to?to.name:'?')+'</span><span class="dr">Debit '+money(amt)+'</span></div><div class="ln"><span>'+esc(DD_INV)+'</span><span class="cr">Credit '+money(amt)+'</span></div></div>';
  if(bad) h+='<div class="flash err" style="margin-top:10px">'+esc(bad)+'</div>';
  return h+'<div style="margin-top:14px;display:flex;gap:10px"><button class="btn" id="dd-a-post"'+(J.sku&&q>0&&!bad?'':' disabled')+'>Take out of stock</button><button class="btn ghost" id="dd-close" type="button">Close</button></div></div>';
}
function ddAdjAcct(why){ return (why==='joel'||why==='joeltruck')?ddAcct('3300'):(why==='cale'||why==='caletruck')?ddAcct('3200'):ddAcct('5017'); }
function ddAdjPost(){
  var J=DD.adj; if(!J||DD.busy) return;
  var st=ddState(), s=st.stock[J.sku], q=Number(J.qty)||0, e=ddR2(ddAvg(s)), to=ddAdjAcct(J.why), inv=ddAcctNamed(DD_INV);
  if(!to||!inv){ DD.err='An account this needs is missing from your Chart of Accounts.'; paintDocs(); return; }
  var why={joel:'Joel personal use',cale:'Cale personal use',joeltruck:'used on Joel truck',caletruck:'used on Cale truck',loss:'damaged or lost'}[J.why];
  ddRun([{amount:ddR2(q*e), desc:"Doc's Diesel "+why, notes:ddNote('ADJ',why.replace(/\s+/g,'-'),[{sku:J.sku,qty:q,each:e}]), dr:to, cr:inv}], J.date, '', function(){
    DD.adj=null; DD.panel=null; DD.msg='✓ Took '+q+' × '+J.sku+' out of stock ('+why+').'; });
}

/* ---- post a list of entries one after another; stop at the first failure and say what did post ---- */
function ddRun(jobs, date, ref, done){
  if(!jobs.length) return;
  DD.busy=true; ddBusy('Posting to the ledger…');
  var ids=[], i=0;
  function next(){
    if(i>=jobs.length){ DD.busy=false; LEDGER_CACHE=null; done(ids); ddReload(); return; }
    var j=jobs[i];
    google.script.run
      .withSuccessHandler(function(res){ ids.push((res&&res.txnId)||'?'); i++; next(); })
      .withFailureHandler(function(e){ console.error("Doc's Diesel: postTransaction failed", e);
        DD.busy=false; LEDGER_CACHE=null;
        DD.err='Could not post: '+(e.message||e)+(ids.length?'. These did post and are in the ledger: '+ids.join(', ')+'. Check the General Ledger before trying again.':'. Nothing was posted.');
        ddReload(); })
      .postTransaction({ date:date, amount:j.amount, desc:j.desc, ref:ref||'', notes:j.notes, direction:'adj',
                         debitAccount:{code:String(j.dr.code),name:j.dr.name}, creditAccount:{code:String(j.cr.code),name:j.cr.name} });
  }
  next();
}
function ddReload(){
  google.script.run
    .withSuccessHandler(function(d){ LEDGER_CACHE=d; if(current==='docs') paintDocs(); })
    .withFailureHandler(function(e){ console.error("Doc's Diesel: ledger reload failed", e); if(current==='docs'){ DD.err='Posted, but the ledger didn’t reload: '+(e.message||e)+'. Open the tab again to refresh.'; paintDocs(); } })
    .getLedgerFull();
}

/* ---- one-time setup: add the two accounts (only when Joel presses the button) ---- */
function ddSetup(btn){
  var miss=ddMissingAccts(); if(!miss.length||DD.busy) return;
  DD.busy=true; btn.disabled=true; btn.textContent='Adding…'; ddBusy('Adding '+miss.length+' account'+(miss.length===1?'':'s')+' to your Chart of Accounts…');
  var i=0, added=[];
  function next(){
    if(i>=miss.length){ DD.busy=false; COA_CACHE=null; DD.msg='✓ Added '+ddAnd(added)+' to your Chart of Accounts.'; paintDocs(); return; }
    var a=miss[i]; a={code:ddFreeCode(a.code),name:a.name,type:a.type,normal:a.normal,stmt:a.stmt,desc:a.desc};
    google.script.run
      .withSuccessHandler(function(){ DATA.accounts.push({code:a.code,name:a.name,type:a.type,normal:a.normal,isMoney:false,archived:false}); added.push(a.code+' '+a.name); i++; next(); })
      .withFailureHandler(function(e){ console.error("Doc's Diesel: addAccount failed", e); DD.busy=false; COA_CACHE=null;
        DD.err='Could not add '+a.name+': '+(e.message||e)+(added.length?'. Added: '+added.join(', ')+'.':''); paintDocs(); })
      .addAccount({code:a.code,name:a.name,type:a.type,normal:a.normal,stmt:a.stmt,desc:a.desc});
  }
  next();
}

/* ---- wiring ---- */
function wireDocs(){
  function on(id,fn){ var el=document.getElementById(id); if(el) el.onclick=fn; }
  on('dd-setup', function(){ ddSetup(this); });
  on('dd-b-recv', function(){ DD.panel=DD.panel==='recv'?null:'recv'; DD.row=null; paintDocs(); });
  on('dd-b-adj',  function(){ DD.panel=DD.panel==='adj'?null:'adj'; DD.row=null; paintDocs(); });
  on('dd-close',  function(){ DD.panel=null; DD.recv=null; DD.sell=null; DD.adj=null; paintDocs(); });
  /* receive */
  var po=$('#dd-r-po'); if(po) po.onchange=function(){ if(this.value) ddRecvStart(parseInt(this.value,10)); else DD.recv=null; paintDocs(); };
  var rd=$('#dd-r-date'); if(rd) rd.onchange=function(){ if(DD.recv) DD.recv.date=this.value; };
  var rows=document.querySelectorAll('[data-ddr]');
  for(var i=0;i<rows.length;i++)(function(tr){
    var n=parseInt(tr.getAttribute('data-ddr'),10), L=DD.recv.lines[n];
    function bind(cls,key,num,repaint){ var el=tr.querySelector(cls); if(!el) return;
      el.onchange=function(){ L[key]=(el.type==='checkbox')?el.checked:el.value;
        if(key==='sku'){ L.sku=ddSku(el.value); var c=DD_CAT[L.sku]; if(c){ L.desc=c.d; L.pack=c.pack; if(L.price===''||L.price==null) L.price=ddR2(c.list*c.pack); } }
        paintDocs(); }; }
    bind('.dd-r-on','on'); bind('.dd-r-sku','sku'); bind('.dd-r-desc','desc'); bind('.dd-r-qty','qty'); bind('.dd-r-price','price'); bind('.dd-r-pack','pack'); bind('.dd-r-keep','keep');
    var rm=tr.querySelector('.dd-r-rm'); if(rm) rm.onclick=function(){ DD.recv.lines.splice(n,1); paintDocs(); };
  })(rows[i]);
  on('dd-r-add', function(){ DD.recv.lines.push({sku:'',desc:'',qty:'',price:'',pack:1,on:true,keep:'biz'}); paintDocs(); });
  on('dd-r-post', function(){ this.disabled=true; ddRecvPost(); });
  /* sale */
  var sd=$('#dd-s-date'); if(sd) sd.onchange=function(){ DD.sell.date=this.value; };
  var sw=$('#dd-s-who'); if(sw) sw.oninput=function(){ DD.sell.who=this.value; };
  var si=$('#dd-s-into'); if(si) si.onchange=function(){ DD.sell.into=this.value; paintDocs(); };
  var srows=document.querySelectorAll('[data-dds]');
  for(var j=0;j<srows.length;j++)(function(tr){
    var n=parseInt(tr.getAttribute('data-dds'),10), L=DD.sell.lines[n];
    tr.querySelector('.dd-s-sku').onchange=function(){ L.sku=this.value; L.price=L.sku?ddPrice(ddState(),L.sku):''; paintDocs(); };
    tr.querySelector('.dd-s-qty').onchange=function(){ L.qty=this.value; paintDocs(); };
    tr.querySelector('.dd-s-price').onchange=function(){ L.price=this.value; paintDocs(); };
    tr.querySelector('.dd-s-rm').onclick=function(){ DD.sell.lines.splice(n,1); if(!DD.sell.lines.length) DD.sell.lines.push({sku:'',qty:1,price:''}); paintDocs(); };
  })(srows[j]);
  on('dd-s-add', function(){ DD.sell.lines.push({sku:'',qty:1,price:''}); paintDocs(); });
  on('dd-s-post', function(){ this.disabled=true; ddSellPost(); });
  /* one-tap row actions */
  var qb=document.querySelectorAll('.dd-q');
  for(var b=0;b<qb.length;b++) qb[b].onclick=function(){ var k=this.getAttribute('data-sku'), m=this.getAttribute('data-mode');
    if(DD.row&&DD.row.sku===k&&DD.row.mode===m){ DD.row=null; paintDocs(); return; }
    DD.row={sku:k, mode:m, qty:1, price:ddPrice(ddState(),k), pay:'Venmo', who:'', whose:'joeltruck', link:'', date:ddToday()}; DD.panel=null; paintDocs(); };
  var qq=$('#dd-q-qty'); if(qq) qq.onchange=function(){ DD.row.qty=this.value; paintDocs(); };
  var qp=$('#dd-q-price'); if(qp) qp.onchange=function(){ DD.row.price=this.value; paintDocs(); };
  var qy=$('#dd-q-pay'); if(qy) qy.onchange=function(){ DD.row.pay=this.value; paintDocs(); };
  var qw=$('#dd-q-who'); if(qw) qw.oninput=function(){ DD.row.who=this.value; };
  var qo=$('#dd-q-whose'); if(qo) qo.onchange=function(){ DD.row.whose=this.value; paintDocs(); };
  var ql=$('#dd-q-link'); if(ql) ql.onchange=function(){ DD.row.link=this.value; paintDocs(); };
  var qd=$('#dd-q-date'); if(qd) qd.onchange=function(){ DD.row.date=this.value; };
  on('dd-q-cancel', function(){ DD.row=null; paintDocs(); });
  on('dd-q-post', function(){ this.disabled=true; ddQuickPost(); });
  /* adjust */
  var as=$('#dd-a-sku'); if(as) as.onchange=function(){ DD.adj.sku=this.value; paintDocs(); };
  var aq=$('#dd-a-qty'); if(aq) aq.onchange=function(){ DD.adj.qty=this.value; paintDocs(); };
  var aw=$('#dd-a-why'); if(aw) aw.onchange=function(){ DD.adj.why=this.value; paintDocs(); };
  var ad=$('#dd-a-date'); if(ad) ad.onchange=function(){ DD.adj.date=this.value; };
  on('dd-a-post', function(){ this.disabled=true; ddAdjPost(); });
}
