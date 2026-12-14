const crypto=require('node:crypto');
module.exports=async(req,res)=>{
res.setHeader('Cache-Control','no-store');
if(req.method!=='POST')return res.status(405).json({error:'POST required'});
try{
const key=process.env.RAZORPAY_KEY_ID,secret=process.env.RAZORPAY_KEY_SECRET;
if(!key||!secret||!key.startsWith('rzp_test_'))return res.status(503).json({error:'Test checkout unavailable'});
const token=req.headers.authorization||'';
const u=await fetch('https://artnoxmutaxqnoppobaf.supabase.co/auth/v1/user',{headers:{apikey:'sb_publishable_SwTrD2wf-se3XUP1pi_HlQ_gysP_4YY',Authorization:token}});
if(!u.ok)return res.status(401).json({error:'Sign in first'});
const user=await u.json();
const auth='Basic '+Buffer.from(key+':'+secret).toString('base64');
async function rz(path,body){const r=await fetch('https://api.razorpay.com/v1/'+path,{method:body?'POST':'GET',headers:{Authorization:auth,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});if(!r.ok)throw Error('Payment provider request failed');return r.json()}
const b=typeof req.body==='string'?JSON.parse(req.body):req.body||{};
if(b.action==='order'){const o=await rz('orders',{amount:1900,currency:'INR',receipt:crypto.randomUUID(),notes:{user_id:user.id,product:'business-analyst'}});return res.json({key,order_id:o.id,amount:1900,currency:'INR'})}
if(b.action==='verify'){
const {razorpay_order_id:o,razorpay_payment_id:p,razorpay_signature:s}=b;
if(!/^order_[A-Za-z0-9]+$/.test(o)||!/^pay_[A-Za-z0-9]+$/.test(p)||! /^[a-f0-9]{64}$/.test(s))return res.status(400).json({error:'Invalid payment details'});
const expected=crypto.createHmac('sha256',secret).update(o+'|'+p).digest();
if(!crypto.timingSafeEqual(expected,Buffer.from(s,'hex')))return res.status(400).json({error:'Invalid signature'});
const order=await rz('orders/'+o),payment=await rz('payments/'+p);
if(order.notes?.user_id!==user.id||order.notes?.product!=='business-analyst'||order.amount!==1900||order.currency!=='INR'||payment.order_id!==o||payment.amount!==1900||payment.currency!=='INR'||payment.status!=='captured')return res.status(409).json({error:'Payment not captured or does not match this account'});
return res.json({verified:true,test:true});
}
return res.status(400).json({error:'Unknown action'});
}catch(e){return res.status(502).json({error:'Checkout request failed. Please retry.'})}
};