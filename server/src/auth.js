import bcrypt from 'bcrypt';
import { query } from './db.js';
export async function requireAuth(req,res,next) {
 try {
  if (!req.session?.userId) return res.status(401).json({ok:false,error:{code:'UNAUTHORIZED',message:'Login required'}});
  const { rows } = await query('SELECT id,email,full_name,status,platform_role FROM users WHERE id=$1',[req.session.userId]);
  if (!rows[0] || rows[0].status!=='active') return res.status(401).json({ok:false,error:{code:'UNAUTHORIZED',message:'Session invalid'}});
  req.user=rows[0]; next();
 } catch(error) { next(error); }
}
export async function workspaceAccess(req,res,next) {
 try {
  const id=req.params.id || req.body.workspaceId || req.query.workspaceId;
  if (!id) return res.status(400).json({ok:false,error:{code:'VALIDATION_ERROR',message:'Workspace is required'}});
  const {rows}=await query(`SELECT w.*,wm.role,o.id AS organization_id FROM workspaces w
    JOIN workspace_members wm ON wm.workspace_id=w.id
    JOIN organizations o ON o.id=w.organization_id
    JOIN organization_entitlements oe ON oe.organization_id=o.id AND oe.product='socialpilot_ai' AND oe.enabled=true
    WHERE w.id=$1 AND wm.user_id=$2 AND wm.status='active' AND w.status='active' AND o.status='active'`,[id,req.user.id]);
  if (!rows[0]) return res.status(403).json({ok:false,error:{code:'FORBIDDEN',message:'Workspace access denied'}});
  req.workspace=rows[0]; next();
 } catch(e){next(e);}
}
export async function verifyPassword(email,password) {
 const {rows}=await query('SELECT id,password_hash,status FROM users WHERE lower(email)=lower($1)',[email]);
 if(!rows[0] || rows[0].status!=='active') return null;
 return await bcrypt.compare(password,rows[0].password_hash) ? rows[0] : null;
}

export function requireSuperAdmin(req,res,next) {
 if (req.user?.platform_role !== 'super_admin') return res.status(403).json({ok:false,error:{code:'FORBIDDEN',message:'MAYPILOT Super Admin access required'}});
 next();
}
