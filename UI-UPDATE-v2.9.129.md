# v2.9.129 — Clean UI
ฐานต้นฉบับ v2.9.128 Patient exclusion (ZIP ที่ได้รับ)

## การปรับ
- แสดงไอคอนเส้นพร้อมข้อความสำหรับหัวหน้าเพจ ปุ่มรีเฟรช/อัปโหลด/คำนวณ/ส่งออกที่เลือก และสถานะสต๊อก
- พับคำอธิบายยาวในส่วนวิธีอ่าน/วิธีคำนวณ/รายละเอียด LIS แบบ HTML details (เปิดได้ทั้ง Staff และ Admin ตามสิทธิ์หน้าเดิม)
- เก็บเวลาข้อมูล LIS คำเตือนข้อมูลเก่า ยอดไม่ผ่านการตรวจระดับถุง ข้อจำกัดยอดวางแผน และเงื่อนไขเลือดหายากไว้บนหน้า
- ไม่แก้สูตร การดึงข้อมูล Supabase การตรวจสอบสิทธิ์ หรือตารางฐานข้อมูล
- เปลี่ยน version ของ asset และ service worker ตามระบบเดิม; การเปิดครั้งแรกจะรีเซ็ต cache ของ Minimum Stock ในเครื่องตามกลไกเดิม ไม่ลบฐาน Supabase

## ติดตั้ง
แตก UPDATE ONLY แล้วอัปโหลดไฟล์ทั้งหมดที่อยู่ใน ZIP ไปยังโฟลเดอร์เดียวกับ index.html บน GitHub (รวมไฟล์บันทึกฉบับนี้) กด Commit changes จากนั้นเปิดเว็บใหม่ ไม่ต้องรัน SQL

## ตรวจสอบ
Node syntax check ผ่าน script.js, cqi-mini.js, wastage-kpi.js, service-worker.js
Chromium ทดสอบขนาด 1280 และ 390 px แบบ fixture offline: Minimum Stock (16 − 5 = 11 และคำเตือนไม่ยืนยัน), Donation (LPRC 16 − 5 = 11, LDPRC 5 − 4 = 1, ข้อมูลเก่า), เปิด/ปิด help, Expiry, Mobile, Upload, Admin markup
ทดสอบเฉพาะการแสดงยอดที่ป้อนเป็น fixture ไม่ใช่การคำนวณจาก LIS จริง; ไม่ได้เชื่อม Supabase, ไม่ได้ทดสอบ Login / export / KPI จริง / service worker install / GitHub deployment หรือเบราว์เซอร์อื่น
