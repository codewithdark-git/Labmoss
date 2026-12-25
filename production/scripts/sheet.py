import sys;from PIL import Image
cut,cols,*ts=sys.argv[1:];cols=int(cols);im=[Image.open(f'.cache/stills/{cut}-{t}.jpg') for t in ts];w,h=im[0].size
s=Image.new('RGB',(w*cols,h*((len(im)+cols-1)//cols)))
for i,x in enumerate(im): s.paste(x,((i%cols)*w,(i//cols)*h))
s.save('.cache/v.png');print(s.size)
