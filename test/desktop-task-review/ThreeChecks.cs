using System;
using System.Windows.Forms;
class ThreeChecks {
 [STAThread] static void Main(){
 var f = new Form { Width=560,Height=230,Text="CUWin QA A3 | 0" };
 var info=new Label{Left=15,Top=10,Width=500,Text="Simulation only. No files or settings are changed."};
 var state=new Label{Left=15,Top=40,Width=500,Text="Count 0 / verified 0"};f.Controls.Add(info);f.Controls.Add(state);
 int n=0,v=0;
 for(int i=0;i<3;i++) {int j=i; var b=new Button{Text="Delete",Left=15+165*i,Top=70,Width=150,Height=45,Name="Sim"+i};f.Controls.Add(b);b.Click+=(s,e)=>{if(j!=n)return; n++;b.Enabled=false;state.Text="Count "+n+" / verified 0"; f.Text="CUWin QA A3 | "+n;};}
 var verify=new Button{Text="Verify",Left=15,Top=125,Width=150,Height=35};f.Controls.Add(verify);verify.Click+=(s,e)=>{v++;state.Text="Count "+n+" / verified "+v;f.Text="CUWin QA A3 | verified "+v;};
 var t=new Timer{Interval=7200000};t.Tick+=(s,e)=>f.Close();t.Start();Application.Run(f);
 }}