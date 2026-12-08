import '../tenancy/plantScope.js';
import mongoose from 'mongoose';
import '../models/index.js';
import { connectDb } from '../config/db.js';
const apply=process.argv.includes('--apply');
try{await connectDb();const Role=mongoose.model('Role');const existing=await Role.findOne({code:'DESIGN_COORDINATOR'}).lean();
if(existing)console.log('Existing role preserved:',existing.code,existing.permissions);
else if(apply){await Role.create({code:'DESIGN_COORDINATOR',name:'Design Coordinator',description:'Assign and coordinate design work; no technical approval authority',permissions:['design.read','sales.read']});console.log('Role created. Assign users, plants and shop floors in Setup > Access.');}
else console.log('Dry run: would create DESIGN_COORDINATOR with design.read and sales.read only.');
}finally{await mongoose.disconnect();}
