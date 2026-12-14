<script setup>
  import wx from 'wx';
  import config from '../../configuration.js';
  import {createLens} from './lens.js';
  import {createLensApi} from './api.js';
  import {captureStill,openFollow} from './capture.js';
  import {createVoicePorts} from './speech.js';
  import {createSound} from './sound.js';
  import {drawLens} from './hud.js';

  export default {
    data:{width:480,height:352,phase:'boot',title:'正在连接',cursor:0},
    onLoad(){
      const real=config.synthetic===false;
      if(config.role==='peer'||(real&&config.role!=='sender')){this.dead=true;window.close();return;}
      const width=Math.round(window.innerWidth||480);
      const height=Math.round(window.innerHeight||352);
      this.setData({width,height});
      this.hidden=false;this.dead=false;this.real=real;this.foreground=true;
      if(real&&typeof window.addEventListener==='function'&&typeof window.removeEventListener==='function'){
        this.blurHandler=()=>this.onBlur();
        this.focusHandler=()=>this.onFocus();
        try{
          window.addEventListener('blur',this.blurHandler);
          window.addEventListener('focus',this.focusHandler);
        }catch{}
      }
      this.sound=createSound({ink:true});
      this.lens=createLens({
        real,
        api:{...createLensApi(config),capture:captureStill,openFollow:real ? openFollow : config.openFollow ?? openFollow},
        voice:real ? createVoicePorts(config) : config.voice ?? createVoicePorts(config),sound:this.sound,
        render:s=>{
          if(this.dead||this.hidden)return;
          // Keep sensitive content out of page data and diagnostic messages.
          this.setData({phase:s.phase,title:s.title,cursor:s.cursor});
          this.paint();
        },
        exit:()=>{this.pause();window.close();},
      });
    },
    onReady(){
      if(this.dead)return;
      this.mounted=true;
      this.ctx=wx.createCanvasContext('lens');
      if(!this.hidden&&!this.dead)this.lens.open();
    },
    onShow(){
      this.foreground=true;this.blurred=false;
      if(this.cancelledKey==='Enter')this.ignoreTapUntil=Date.now()+360;
      this.hidden=false;
      if(this.mounted&&!this.dead)this.lens.open();
    },
    onBlur(){
      if(!this.real||this.dead||!this.foreground)return;
      this.blurred=true;this.pause();
    },
    onFocus(){
      if(!this.blurred||this.dead||!this.foreground)return;
      this.onShow();
    },
    onHide(){this.foreground=false;this.pause();},
    onUnload(){
      this.dead=true;this.foreground=false;
      this.sound?.dispose?.();this.sound=null;
      this.pause();this.ctx=null;this.lens=null;
      if(this.blurHandler){
        try{window.removeEventListener('blur',this.blurHandler);}catch{}
        try{window.removeEventListener('focus',this.focusHandler);}catch{}
      }
    },
    pause(){
      this.hidden=true;
      if(this.down)this.cancelledKey=this.down.code;
      this.down=null;
      this.stopAnimation();
      this.lens?.hide();
      if(this.ctx&&!this.dead){
        this.ctx.clearRect(0,0,this.data.width,this.data.height);
        this.ctx.flush();
      }
    },
    stopAnimation(){
      // Ink Web accepts only integer handles, including on the very first frame.
      if(this.animation!=null)clearTimeout(this.animation);
      this.animation=null;
    },
    paint(){
      this.stopAnimation();
      if(this.dead||this.hidden||!this.ctx)return;
      const s=this.lens.view();
      drawLens(this.ctx,this.data.width,this.data.height,s);
      const fast=['intro','story','preference','ready','search','locating','found','empty','pair','impactStyle','chargeLevel','ending','interact','personal','frequency','welcome'].includes(s.phase);
      const moves=['compose','unread','approved','joining','room','attachment','attaching','delivering','suggesting','preparing','story','welcome','ready','preference','pending','invite','assistant','dictate','probe','boot','sending','saving','locating','retaining','recording','personal'];
      if(fast||moves.includes(s.phase)||['data','settings','profile','heartSettings','gender','voiceModel','recordDetail'].includes(s.phase)){
        this.animation=setTimeout(()=>{this.animation=null;this.paint();},fast?50:145);
      }
    },
    onNetworkStatus(e){
      if(e.online===false)this.lens?.offline();
      else if(e.online===true)this.lens?.online();
    },
    onKeyDown(e){
      if(this.dead||this.hidden||e.repeat)return;
      this.cancelledKey=null;
      if(e.code==='Enter')this.ignoreTapUntil=0;
      // Anchor an action to the screen it started on. A held confirm at
      // the last frame of a transition cannot activate the following menu.
      this.down={code:e.code,phase:this.data.phase};
    },
    onKeyUp(e){
      if(this.dead||this.hidden||!['Backspace','ArrowUp','ArrowDown','Enter','ArrowLeft','ArrowRight'].includes(e.code))return;
      if(['ArrowLeft','ArrowRight'].includes(e.code)&&this.data.phase!=='frequency')return;
      e.preventDefault();
      const down=this.down;
      this.down=null;
      const crossing=down?.code===e.code&&down.phase!==this.data.phase&&
        !(down.phase==='intro'&&this.data.phase==='story');
      if(e.repeat||this.cancelledKey===e.code||crossing){
        this.cancelledKey=null;
        if(e.code==='Enter')this.ignoreTapUntil=Date.now()+360;
        return;
      }
      this.lens.press(e.code);
    },
    activate(){
      if(this.hidden||this.dead||this.down?.code==='Enter'||
          Date.now()<this.ignoreTapUntil)return;
      this.lens?.press('Enter','tap');
    }
  };
</script>
<page>
  <view class="lens" bindtap="activate">
    <canvas id="lens" width="{{width}}" height="{{height}}" style="width:{{width}}px;height:{{height}}px;"></canvas>
  </view>
</page>
<style>
  .lens {width:100%;height:100%;background-color:#000000;overflow:hidden;}
</style>
