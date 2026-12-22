const fs=require('fs'); const path=require('path');
function walk(d){ let out=[]; for(const e of fs.readdirSync(d,{withFileTypes:true})){ const p=path.join(d,e.name); if(e.isDirectory()) out=out.concat(walk(p)); else if(p.endsWith('.js')) out.push(p);} return out; }
const code=walk('server').map(f=>fs.readFileSync(f,'utf8')).join('\n').toUpperCase();
const sql=fs.readdirSync('db').filter(f=>f.endsWith('.sql')).sort().map(f=>fs.readFileSync(path.join('db',f),'utf8')).join('\n').toUpperCase();
const realTables=['ACTIVITY_LOG','ANNOUNCEMENTS','ATTENDANCE','AUDIT_CHAIN_HEAD','BLACKOUT_DATES','BOOKINGS','BOOKING_MEMBERS','COUNSELING_AVAILABILITY','COUNSELING_SESSIONS','COUNSELING_THREADS','COUNSELING_UNAVAILABLE_DATES','COURSES','FEEDBACK','FOLLOW_UPS','NOTIFICATIONS','PASSWORD_RESET_TOKENS','PRESENTATION_SUBMISSIONS','REMINDER_LOG','ROOMS','ROOMS_CATALOG','RUBRICS','RUBRIC_CRITERIA','RUBRIC_EVALUATIONS','RUBRIC_SCORES','SECURITY_QUESTIONS','SESSIONS','SESSION_NOTES','SLOTS','STUDENTS','SUBMISSION_FILES','SUBMISSION_MARKS','SUBMISSION_VERSIONS','SUBMISSION_VERSION_FILES','SYSTEM_SETTINGS','TEACHERS','TEACHER_COURSES','USERS','WAITLIST'];
const missingInSql=realTables.filter(t=>!new RegExp('\\bCREATE\\s+TABLE\\s+'+t+'\\b').test(sql) && !new RegExp('\\bALTER\\s+TABLE\\s+'+t+'\\b').test(sql));
const usedMissing=[]; 
for(const t of realTables){ const used=new RegExp('\\b(FROM|JOIN|INTO|UPDATE)\\s+'+t+'\\b').test(code); const inSql=new RegExp('\\bCREATE\\s+TABLE\\s+'+t+'\\b').test(sql) || new RegExp('\\bALTER\\s+TABLE\\s+'+t+'\\b').test(sql) || (t==='DUAL'); if(used && !inSql) usedMissing.push(t); }
console.log('tablesUsedButNoCreate/AlterInSql='+JSON.stringify(usedMissing));
console.log('allTablesHaveSqlDef='+JSON.stringify(missingInSql));
