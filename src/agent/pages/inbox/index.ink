<script setup>
  import wx from 'wx';
  import config from '../../configuration.js';
  import {createInboxApi,playClip} from './api.js';
  import {createInbox} from './inbox.js';
  import {drawInbox} from './paint.js';

  export default {
    data:{width:480,height:352,phase:'opening',cursor:0},
    onLoad(){
      // Notification data is not a capability. Always reload peer state.
      const info=wx.getWindowInfo?.();
      this.setData({
        width:Math.round(window.innerWidth||info?.windowWidth||480),
        height:Math.round(window.innerHeight||info?.windowHeight||352),
      });
      this.hidden=false;this.dead=false;
      this.inbox=createInbox({
        api:createInboxApi(config),synthetic:config.synthetic===true,
        playClip:config.playClip ?? playClip,
        render:s=>{
          if(this.hidden||this.dead)return;
          this.setData({phase:s.phase,cursor:s.cursor});
          this.paint();
        },
        dismiss:()=>{this.pause();window.close();},
        exit:()=>{this.pause();window.close();},
      });
    },
    onReady(){
      this.ctx=wx.createCanvasContext('inbox');
      if(!this.hidden&&!this.dead)this.inbox.open();
    },
    onShow(){
      this.hidden=false;
      if(this.ctx&&!this.dead)this.inbox.open();
    },
    onHide(){this.pause();},
    onUnload(){this.dead=true;this.pause();this.ctx=this.inbox=null;},
    stopAnimation(){
      if(this.animation!=null)clearTimeout(this.animation);
      this.animation=null;
    },
    pause(){
      this.hidden=true;this.stopAnimation();this.inbox?.hide();
      if(this.ctx&&!this.dead){
        this.ctx.clearRect(0,0,this.data.width,this.data.height);
        this.ctx.flush();
      }
    },
    paint(){
      this.stopAnimation();
      if(this.hidden||this.dead||!this.ctx)return;
      const s=this.inbox.view();
      drawInbox(this.ctx,this.data.width,this.data.height,s);
      if(s.phase==='preview'||s.phase==='opening'||s.phase==='decision'||s.phase==='diving'||s.gesture||s.phase==='approved'||s.phase==='room'||(s.phase==='answering'&&!s.declining)||s.playing){
        this.animation=setTimeout(()=>{this.animation=null;this.paint();},s.phase==='diving'||s.gesture?60:110);
      }
    },
    onNetworkStatus(e){if(e.online===false)this.inbox?.offline();},
    onKeyUp(e){
      if(this.dead||this.hidden||!['Backspace','ArrowUp','ArrowDown','Enter'].includes(e.code))return;
      e.preventDefault();
      if(!e.repeat)this.inbox.press(e.code);
    },
    activate(e){
      if(this.dead||this.hidden||!this.inbox)return;
      const touch=e?.changedTouches?.[0]??e?.touches?.[0];
      // Ink Web sends viewport coordinates directly on the full-screen tap.
      const x=touch?.clientX??e?.clientX??e?.detail?.x;
      const y=touch?.clientY??e?.clientY??e?.detail?.y;
      if(Number.isFinite(x)&&Number.isFinite(y))this.inbox.tapAt(this.data.width,x,y);
      else if(x==null&&y==null)this.inbox.press('Enter','tap');
    }
  };
</script>
<page>
  <view class="inbox" bindtap="activate">
    <canvas id="inbox" width="{{width}}" height="{{height}}" style="width:{{width}}px;height:{{height}}px;"></canvas>
  </view>
</page>
<style>
  .inbox {width:100%;height:100%;background-color:#000000;overflow:hidden;}
</style>
